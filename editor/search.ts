import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { locateFootnoteOnPage } from './doc-query';
import { getControlCount, parseJsonSafe, readTableDimensions } from './engine';
import type { FootnoteCursor, SearchMatch, SelectionRect } from './types';

interface RawReplaceAllResponse {
  ok?: boolean;
  count?: number;
}

const MAX_MATCHES = 1000;

function foldByScalar(text: string): string {
  const scalars = Array.from(text);
  let out = '';
  for (let i = 0; i < scalars.length; i++) {
    out += scalars[i].toLowerCase();
  }
  return out;
}

function collectMatchesInString(
  haystack: string,
  needle: string,
  caseSensitive: boolean
): Array<{ charOffset: number; length: number }> {
  if (!haystack || !needle) {
    return [];
  }

  if (caseSensitive) {
    const haystackChars = Array.from(haystack);
    const needleChars = Array.from(needle);
    const needleLen = needleChars.length;
    if (needleLen === 0 || needleLen > haystackChars.length) {
      return [];
    }
    const matches: Array<{ charOffset: number; length: number }> = [];
    let i = 0;
    while (i <= haystackChars.length - needleLen) {
      let matched = true;
      for (let j = 0; j < needleLen; j++) {
        if (haystackChars[i + j] !== needleChars[j]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        matches.push({ charOffset: i, length: needleLen });
        i += needleLen;
      } else {
        i += 1;
      }
    }
    return matches;
  }

  const scalars = Array.from(haystack);
  const foldedParts: string[] = [];
  const boundaryPositions = new Array<number>(scalars.length + 1);
  let foldedLen = 0;
  for (let s = 0; s < scalars.length; s++) {
    boundaryPositions[s] = foldedLen;
    const part = scalars[s].toLowerCase();
    foldedParts.push(part);
    foldedLen += part.length;
  }
  boundaryPositions[scalars.length] = foldedLen;

  const foldedSource = foldedParts.join('');
  const target = foldByScalar(needle);
  if (!target || target.length > foldedSource.length) {
    return [];
  }

  const boundaryToScalar = new Int32Array(foldedLen + 1).fill(-1);
  for (let s = 0; s <= scalars.length; s++) {
    boundaryToScalar[boundaryPositions[s]] = s;
  }

  const matches: Array<{ charOffset: number; length: number }> = [];
  let idx = 0;
  while (idx <= foldedSource.length - target.length) {
    const found = foldedSource.indexOf(target, idx);
    if (found === -1) {
      break;
    }
    const startScalar = boundaryToScalar[found];
    const endScalar = boundaryToScalar[found + target.length];
    if (startScalar !== -1 && endScalar !== -1 && endScalar > startScalar) {
      matches.push({ charOffset: startScalar, length: endScalar - startScalar });
      idx = found + target.length;
    } else {
      idx = found + 1;
    }
  }
  return matches;
}

function collectSectionHeaderFooters(doc: HwpDocument): Map<string, number[]> {
  const grouped = new Map<string, number[]>();
  const seen = new Set<string>();
  try {
    const rawList = doc.getHeaderFooterList(0, true, 0);
    const list = parseJsonSafe<{
      items?: Array<{ sectionIdx?: number; isHeader?: boolean; applyTo?: number }>;
    }>(rawList, {});
    for (const item of list.items ?? []) {
      const sec = Number(item.sectionIdx ?? 0);
      const isHeader = Boolean(item.isHeader);
      const applyTo = Number(item.applyTo ?? 0);
      const dedupeKey = `${sec}:${isHeader}:${applyTo}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const bucketKey = `${sec}:${isHeader ? 'h' : 'f'}`;
      const existing = grouped.get(bucketKey);
      if (existing) {
        existing.push(applyTo);
      } else {
        grouped.set(bucketKey, [applyTo]);
      }
    }
    for (const applyTos of grouped.values()) {
      applyTos.sort((a, b) => a - b);
    }
  } catch {
    // Ignore when header/footer listing is unavailable
  }
  return grouped;
}

function resolveHeaderFooterPage(
  doc: HwpDocument,
  sectionIndex: number,
  applyTo: number
): number {
  const maxPage = Math.max(0, doc.pageCount() - 1);
  let page = 0;
  try {
    const preview = parseJsonSafe<{ ok?: boolean; pageIndex?: number }>(
      doc.getHeaderFooterPreviewPage(sectionIndex),
      {}
    );
    if (preview.ok && typeof preview.pageIndex === 'number') {
      page = Math.max(0, Math.min(maxPage, preview.pageIndex));
    }
  } catch {
    page = 0;
  }
  // applyTo: 1 = even pages (1-based => odd 0-based index), 2 = odd pages (1-based => even 0-based index)
  if (applyTo === 1 && page % 2 === 0 && page + 1 <= maxPage) {
    return page + 1;
  }
  if (applyTo === 2 && page % 2 === 1 && page + 1 <= maxPage) {
    return page + 1;
  }
  return page;
}

export function findAllMatches(
  doc: HwpDocument,
  query: string,
  caseSensitive = false,
  maxMatches = MAX_MATCHES
): SearchMatch[] {
  if (!query || maxMatches <= 0) {
    return [];
  }

  const matches: SearchMatch[] = [];
  const sectionCount = doc.getSectionCount();
  const hfBySection = collectSectionHeaderFooters(doc);

  const scanHeaderFooters = (s: number, isHeader: boolean): boolean => {
    const applyTos = hfBySection.get(`${s}:${isHeader ? 'h' : 'f'}`) ?? [];
    for (const applyTo of applyTos) {
      let hfInfo: { ok?: boolean; exists?: boolean; paraCount?: number } | null = null;
      try {
        hfInfo = parseJsonSafe<{ ok?: boolean; exists?: boolean; paraCount?: number } | null>(
          doc.getHeaderFooter(s, isHeader, applyTo),
          null
        );
      } catch {
        continue;
      }
      if (!hfInfo?.ok || !hfInfo.exists) continue;
      const hfParaCount = Number(hfInfo.paraCount ?? 0);
      for (let hfPara = 0; hfPara < hfParaCount; hfPara++) {
        let paraInfo: { ok?: boolean; text?: string } | null = null;
        try {
          paraInfo = parseJsonSafe<{ ok?: boolean; text?: string } | null>(
            doc.getHeaderFooterParaInfo(s, isHeader, applyTo, hfPara),
            null
          );
        } catch {
          continue;
        }
        const hfText = paraInfo?.ok ? (paraInfo.text ?? '') : '';
        if (!hfText) continue;
        for (const m of collectMatchesInString(hfText, query, caseSensitive)) {
          matches.push({
            sectionIndex: s,
            paragraphIndex: 0,
            charOffset: m.charOffset,
            length: m.length,
            headerFooterContext: { isHeader, applyTo, hfPara }
          });
          if (matches.length >= maxMatches) {
            return true;
          }
        }
      }
    }
    return false;
  };

  for (let s = 0; s < sectionCount; s++) {
    if (scanHeaderFooters(s, true)) return matches;

    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      const len = doc.getParagraphLength(s, p);
      if (len > 0) {
        const text = doc.getTextRange(s, p, 0, len);
        for (const m of collectMatchesInString(text, query, caseSensitive)) {
          matches.push({
            sectionIndex: s,
            paragraphIndex: p,
            charOffset: m.charOffset,
            length: m.length
          });
          if (matches.length >= maxMatches) {
            return matches;
          }
        }
      }

      const ctrlCount = getControlCount(doc, s, p);
      for (let ci = 0; ci < ctrlCount; ci++) {
        // Scan footnote/endnote inline controls before equation/table probes
        try {
          const rawFn = doc.getFootnoteInfo(s, p, ci);
          if (rawFn && rawFn !== 'null') {
            const fnInfo = parseJsonSafe<{ ok?: boolean; texts?: string[] } | null>(rawFn, null);
            if (fnInfo?.ok && Array.isArray(fnInfo.texts)) {
              for (let fnPara = 0; fnPara < fnInfo.texts.length; fnPara++) {
                const fnText = fnInfo.texts[fnPara] ?? '';
                if (!fnText) continue;
                for (const m of collectMatchesInString(fnText, query, caseSensitive)) {
                  matches.push({
                    sectionIndex: s,
                    paragraphIndex: p,
                    charOffset: m.charOffset,
                    length: m.length,
                    footnoteContext: { parentPara: p, ctrlIdx: ci, fnPara }
                  });
                  if (matches.length >= maxMatches) {
                    return matches;
                  }
                }
              }
              continue;
            }
          }
        } catch {
          // Not a footnote control
        }

        // Skip equation controls (equations also report 1x1 dimensions)
        try {
          const eqRaw = doc.getEquationProperties(s, p, ci, 0, 0);
          if (eqRaw && eqRaw.includes('script')) {
            continue;
          }
        } catch {
          // Not an equation
        }

        const dims = readTableDimensions(doc, s, p, ci);
        const cellCount = Number(dims?.cellCount ?? 0);
        if (!Number.isSafeInteger(cellCount) || cellCount <= 0) continue;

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
            for (const m of collectMatchesInString(cellText, query, caseSensitive)) {
              matches.push({
                sectionIndex: s,
                paragraphIndex: p,
                charOffset: m.charOffset,
                length: m.length,
                cellContext: {
                  parentPara: p,
                  ctrlIdx: ci,
                  cellIdx,
                  cellPara: cp
                }
              });
              if (matches.length >= maxMatches) {
                return matches;
              }
            }
          }
        }
      }
    }

    if (scanHeaderFooters(s, false)) return matches;
  }

  return matches;
}

function footnoteLocForMatch(
  doc: HwpDocument,
  match: SearchMatch
): { pageIndex: number; footnoteIndex: number } | null {
  const f = match.footnoteContext;
  if (!f) return null;
  const cursor: FootnoteCursor = {
    kind: 'footnote',
    sectionIndex: match.sectionIndex,
    parentParaIndex: f.parentPara,
    controlIndex: f.ctrlIdx,
    fnParaIndex: f.fnPara,
    charOffset: match.charOffset,
    pageIndex: -1,
    footnoteIndex: -1
  };
  return locateFootnoteOnPage(doc, cursor);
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
    if (match.footnoteContext) {
      const f = match.footnoteContext;
      const loc = footnoteLocForMatch(doc, match);
      if (!loc) return [];
      const raw = doc.getSelectionRectsInFootnote(
        loc.pageIndex,
        loc.footnoteIndex,
        f.fnPara,
        match.charOffset,
        f.fnPara,
        match.charOffset + match.length
      );
      return parseJsonSafe<SelectionRect[]>(raw, []);
    }
    if (match.headerFooterContext) {
      const hf = match.headerFooterContext;
      const pageNum = resolveHeaderFooterPage(doc, match.sectionIndex, hf.applyTo);
      const raw = doc.getSelectionRectsInHeaderFooter(
        match.sectionIndex,
        hf.isHeader,
        hf.applyTo,
        pageNum,
        hf.hfPara,
        match.charOffset,
        hf.hfPara,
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
  if (match.headerFooterContext) {
    return resolveHeaderFooterPage(doc, match.sectionIndex, match.headerFooterContext.applyTo);
  }
  if (match.footnoteContext) {
    const loc = footnoteLocForMatch(doc, match);
    if (loc) return loc.pageIndex;
  }
  const para = match.cellContext
    ? match.cellContext.parentPara
    : (match.footnoteContext?.parentPara ?? match.paragraphIndex);
  const res = parseJsonSafe<{ ok?: boolean; page?: number }>(
    doc.getPageOfPosition(match.sectionIndex, para),
    {}
  );
  return typeof res.page === 'number' ? res.page : 0;
}

export function matchStillMatches(
  doc: HwpDocument,
  match: SearchMatch,
  query: string,
  caseSensitive: boolean
): boolean {
  if (!query || match.charOffset < 0 || match.length <= 0) {
    return false;
  }
  try {
    if (match.sectionIndex < 0 || match.sectionIndex >= doc.getSectionCount()) {
      return false;
    }
    let actual = '';
    if (match.cellContext) {
      const c = match.cellContext;
      if (c.parentPara < 0 || c.parentPara >= doc.getParagraphCount(match.sectionIndex)) {
        return false;
      }
      const cellParaCount = doc.getCellParagraphCount(
        match.sectionIndex,
        c.parentPara,
        c.ctrlIdx,
        c.cellIdx
      );
      if (c.cellPara < 0 || c.cellPara >= cellParaCount) {
        return false;
      }
      const cellLen = doc.getCellParagraphLength(
        match.sectionIndex,
        c.parentPara,
        c.ctrlIdx,
        c.cellIdx,
        c.cellPara
      );
      if (match.charOffset + match.length > cellLen) {
        return false;
      }
      actual = doc.getTextInCell(
        match.sectionIndex,
        c.parentPara,
        c.ctrlIdx,
        c.cellIdx,
        c.cellPara,
        match.charOffset,
        match.length
      );
    } else if (match.footnoteContext) {
      const f = match.footnoteContext;
      const fnInfo = parseJsonSafe<{ ok?: boolean; texts?: string[] } | null>(
        doc.getFootnoteInfo(match.sectionIndex, f.parentPara, f.ctrlIdx),
        null
      );
      if (!fnInfo?.ok || !Array.isArray(fnInfo.texts) || f.fnPara < 0 || f.fnPara >= fnInfo.texts.length) {
        return false;
      }
      const chars = Array.from(fnInfo.texts[f.fnPara] ?? '');
      if (match.charOffset + match.length > chars.length) {
        return false;
      }
      actual = chars.slice(match.charOffset, match.charOffset + match.length).join('');
    } else if (match.headerFooterContext) {
      const hf = match.headerFooterContext;
      const paraInfo = parseJsonSafe<{ ok?: boolean; text?: string } | null>(
        doc.getHeaderFooterParaInfo(match.sectionIndex, hf.isHeader, hf.applyTo, hf.hfPara),
        null
      );
      if (!paraInfo?.ok) {
        return false;
      }
      const chars = Array.from(paraInfo.text ?? '');
      if (match.charOffset + match.length > chars.length) {
        return false;
      }
      actual = chars.slice(match.charOffset, match.charOffset + match.length).join('');
    } else {
      if (match.paragraphIndex < 0 || match.paragraphIndex >= doc.getParagraphCount(match.sectionIndex)) {
        return false;
      }
      const paraLen = doc.getParagraphLength(match.sectionIndex, match.paragraphIndex);
      if (match.charOffset + match.length > paraLen) {
        return false;
      }
      actual = doc.getTextRange(
        match.sectionIndex,
        match.paragraphIndex,
        match.charOffset,
        match.length
      );
    }
    return caseSensitive ? actual === query : foldByScalar(actual) === foldByScalar(query);
  } catch {
    return false;
  }
}

export function replaceMatchAt(
  doc: HwpDocument,
  match: SearchMatch,
  replacement: string,
  verify?: { query: string; caseSensitive: boolean }
): boolean {
  if (verify && !matchStillMatches(doc, match, verify.query, verify.caseSensitive)) {
    return false;
  }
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

    if (match.footnoteContext) {
      const f = match.footnoteContext;
      const delRes = parseJsonSafe<{ ok?: boolean }>(
        doc.deleteTextInFootnote(
          match.sectionIndex,
          f.parentPara,
          f.ctrlIdx,
          f.fnPara,
          match.charOffset,
          match.length
        ),
        {}
      );
      if (delRes.ok === false) return false;
      if (replacement) {
        const insRes = parseJsonSafe<{ ok?: boolean }>(
          doc.insertTextInFootnote(
            match.sectionIndex,
            f.parentPara,
            f.ctrlIdx,
            f.fnPara,
            match.charOffset,
            replacement
          ),
          {}
        );
        if (insRes.ok === false) return false;
      }
      return true;
    }

    if (match.headerFooterContext) {
      const hf = match.headerFooterContext;
      const repRes = parseJsonSafe<{ ok?: boolean }>(
        doc.replaceRangeInHeaderFooter(
          match.sectionIndex,
          hf.isHeader,
          hf.applyTo,
          hf.hfPara,
          match.charOffset,
          hf.hfPara,
          match.charOffset + match.length,
          replacement
        ),
        {}
      );
      return repRes.ok !== false;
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
  const matches = findAllMatches(doc, query, caseSensitive, Number.POSITIVE_INFINITY);
  if (matches.length === 0) {
    const res = parseJsonSafe<RawReplaceAllResponse>(
      doc.replaceAll(query, replacement, caseSensitive),
      {}
    );
    return res.ok ? Number(res.count ?? 0) : 0;
  }

  let count = 0;
  let batched = false;
  try {
    doc.beginBatch();
    batched = true;
  } catch {
    // Proceed unbatched if unavailable
  }
  try {
    for (let i = matches.length - 1; i >= 0; i--) {
      if (replaceMatchAt(doc, matches[i], replacement)) {
        count++;
      }
    }
  } finally {
    if (batched) {
      try {
        doc.endBatch();
      } catch {
        // Ignore batch teardown errors
      }
    }
  }
  return count;
}
