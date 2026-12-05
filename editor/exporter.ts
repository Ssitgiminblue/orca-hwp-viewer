import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { parseJsonSafe } from './engine';
import { sanitizeSvgMarkup } from './sanitize';
import type { CellInfo, TableDimensions } from './types';

interface HeaderFooterEntry {
  section: number;
  kind: 'header' | 'footer';
  label: string;
  text: string;
}

interface FootnoteEntry {
  number: number;
  text: string;
}

const HEADING_STYLE_RE = /(?:개요|Outline)\s*([1-7])/i;

function getControlCount(doc: HwpDocument, section: number, para: number): number {
  const positions = parseJsonSafe<unknown[]>(doc.getControlTextPositions(section, para), []);
  return Array.isArray(positions) ? positions.length : 0;
}

function getEquationScript(
  doc: HwpDocument,
  section: number,
  para: number,
  controlIdx: number
): string | null {
  try {
    const raw = doc.getEquationProperties(section, para, controlIdx, 0, 0);
    if (!raw || !raw.includes('script')) {
      return null;
    }
    const parsed = JSON.parse(raw) as { script?: string };
    return parsed.script?.trim() || null;
  } catch {
    return null;
  }
}

function readCellText(
  doc: HwpDocument,
  section: number,
  para: number,
  controlIdx: number,
  cellIdx: number
): string {
  let paraCount = 0;
  try {
    paraCount = doc.getCellParagraphCount(section, para, controlIdx, cellIdx);
  } catch {
    return '';
  }
  const lines: string[] = [];
  for (let cp = 0; cp < paraCount; cp++) {
    try {
      const len = doc.getCellParagraphLength(section, para, controlIdx, cellIdx, cp);
      lines.push(len > 0 ? doc.getTextInCell(section, para, controlIdx, cellIdx, cp, 0, len) : '');
    } catch {
      // Skip unreadable cell paragraph
    }
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

function getTableMatrix(
  doc: HwpDocument,
  section: number,
  para: number,
  controlIdx: number
): string[][] | null {
  let dims: TableDimensions | null = null;
  try {
    const raw = doc.getTableDimensions(section, para, controlIdx);
    if (!raw || raw === 'null') {
      return null;
    }
    dims = JSON.parse(raw) as TableDimensions;
  } catch {
    return null;
  }
  const rows = Number(dims?.rowCount ?? 0);
  const cols = Number(dims?.colCount ?? 0);
  const cellCount = Number(dims?.cellCount ?? rows * cols);
  if (rows <= 0 || cols <= 0) {
    return null;
  }

  const grid: string[][] = Array.from({ length: rows }, () => Array(cols).fill(''));
  for (let ci = 0; ci < cellCount; ci++) {
    let row = Math.floor(ci / cols);
    let col = ci % cols;
    try {
      const info = JSON.parse(doc.getCellInfo(section, para, controlIdx, ci)) as Partial<CellInfo>;
      if (typeof info.row === 'number') row = info.row;
      if (typeof info.col === 'number') col = info.col;
    } catch {
      // Fall back to row-major grid placement
    }
    if (row >= 0 && row < rows && col >= 0 && col < cols) {
      grid[row][col] = readCellText(doc, section, para, controlIdx, ci);
    }
  }
  return grid;
}

function getImageMime(
  doc: HwpDocument,
  section: number,
  para: number,
  controlIdx: number
): string | null {
  try {
    const mime = doc.getControlImageMime(section, para, controlIdx);
    return mime ? mime : null;
  } catch {
    return null;
  }
}

function headingLevelForParagraph(doc: HwpDocument, section: number, para: number): number {
  try {
    const raw = doc.getStyleAt(section, para);
    const parsed = parseJsonSafe<{ name?: string }>(raw, { name: raw });
    const match = HEADING_STYLE_RE.exec(parsed.name ?? '');
    if (match) {
      return Math.min(6, Number(match[1]));
    }
  } catch {
    // Ignore missing style
  }
  return 0;
}

function collectHeadersFooters(doc: HwpDocument): HeaderFooterEntry[] {
  const out: HeaderFooterEntry[] = [];
  const seen = new Set<string>();
  const sectionCount = doc.getSectionCount();
  for (let s = 0; s < sectionCount; s++) {
    for (const isHeader of [true, false]) {
      let rawList = '';
      try {
        rawList = doc.getHeaderFooterList(s, isHeader, 0);
      } catch {
        continue;
      }
      const list = parseJsonSafe<{
        items?: Array<{ sectionIdx?: number; isHeader?: boolean; applyTo?: number; label?: string }>;
      }>(rawList, {});
      for (const item of list.items ?? []) {
        const sec = Number(item.sectionIdx ?? s);
        const hdr = Boolean(item.isHeader);
        const applyTo = Number(item.applyTo ?? 0);
        const key = `${sec}:${hdr}:${applyTo}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const info = JSON.parse(doc.getHeaderFooter(sec, hdr, applyTo)) as {
            exists?: boolean;
            text?: string;
            label?: string;
          };
          const text = (info.text ?? '').trim();
          if (info.exists && text) {
            out.push({
              section: sec,
              kind: hdr ? 'header' : 'footer',
              label: info.label ?? item.label ?? '',
              text
            });
          }
        } catch {
          // Ignore invalid header/footer
        }
      }
    }
  }
  return out;
}

function collectFootnotes(doc: HwpDocument): FootnoteEntry[] {
  const out: FootnoteEntry[] = [];
  const sectionCount = doc.getSectionCount();
  for (let s = 0; s < sectionCount; s++) {
    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      const n = getControlCount(doc, s, p);
      for (let ci = 0; ci < n; ci++) {
        try {
          const raw = doc.getFootnoteInfo(s, p, ci);
          if (!raw || raw === 'null') continue;
          const parsed = JSON.parse(raw) as { ok?: boolean; number?: number; texts?: string[] };
          if (parsed.ok) {
            out.push({
              number: Number(parsed.number ?? out.length + 1),
              text: (parsed.texts ?? []).join(' ').trim()
            });
          }
        } catch {
          // Not a footnote
        }
      }
    }
  }
  return out;
}

export function exportToMarkdown(doc: HwpDocument): string {
  const blocks: string[] = [];
  const hfs = collectHeadersFooters(doc);
  const headers = hfs.filter((h) => h.kind === 'header');
  if (headers.length > 0) {
    blocks.push(headers.map((h) => `> **머리말** (${h.label || `${h.section + 1}구역`}): ${h.text}`).join('\n'));
  }

  const sectionCount = doc.getSectionCount();
  for (let s = 0; s < sectionCount; s++) {
    if (s > 0) {
      blocks.push('---');
    }
    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      const len = doc.getParagraphLength(s, p);
      const text = len > 0 ? doc.getTextRange(s, p, 0, len).trimEnd() : '';
      if (text) {
        const level = headingLevelForParagraph(doc, s, p);
        blocks.push(level > 0 ? `${'#'.repeat(level)} ${text}` : text);
      }

      const n = getControlCount(doc, s, p);
      for (let ci = 0; ci < n; ci++) {
        // Check equation before table because equations can report 1x1 dimensions
        const eq = getEquationScript(doc, s, p, ci);
        if (eq) {
          blocks.push(`$$${eq}$$`);
          continue;
        }
        const table = getTableMatrix(doc, s, p, ci);
        if (table) {
          const [header, ...rows] = table;
          const esc = (cell: string) => cell.replace(/\|/g, '\\|');
          const lines = [
            `| ${header.map(esc).join(' | ')} |`,
            `| ${header.map(() => '---').join(' | ')} |`,
            ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)
          ];
          blocks.push(lines.join('\n'));
          continue;
        }
        const mime = getImageMime(doc, s, p, ci);
        if (mime) {
          blocks.push(`![이미지](embedded:${mime})`);
        }
      }
    }
  }

  const footers = hfs.filter((h) => h.kind === 'footer');
  if (footers.length > 0) {
    blocks.push(footers.map((f) => `> **꼬리말** (${f.label || `${f.section + 1}구역`}): ${f.text}`).join('\n'));
  }

  const footnotes = collectFootnotes(doc);
  if (footnotes.length > 0) {
    blocks.push(footnotes.map((fn) => `[^${fn.number}]: ${fn.text}`).join('\n'));
  }

  return blocks.join('\n\n') + '\n';
}

export function exportToPlainText(doc: HwpDocument): string {
  const lines: string[] = [];
  const sectionCount = doc.getSectionCount();
  for (let s = 0; s < sectionCount; s++) {
    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      const len = doc.getParagraphLength(s, p);
      lines.push(len > 0 ? doc.getTextRange(s, p, 0, len) : '');
      const n = getControlCount(doc, s, p);
      for (let ci = 0; ci < n; ci++) {
        if (getEquationScript(doc, s, p, ci)) {
          continue;
        }
        const table = getTableMatrix(doc, s, p, ci);
        if (table) {
          for (const row of table) {
            lines.push(row.join('\t'));
          }
        }
      }
    }
  }
  return lines.join('\n');
}

export function exportPageSvg(doc: HwpDocument, pageIndex: number): string {
  return sanitizeSvgMarkup(doc.renderPageSvg(pageIndex));
}

export function exportToStandaloneHtml(doc: HwpDocument, title: string): string {
  const count = doc.pageCount();
  const pages: string[] = [];
  for (let i = 0; i < count; i++) {
    const svg = sanitizeSvgMarkup(doc.renderPageSvg(i), `p${i}-`);
    pages.push(`<section class="page" data-page="${i + 1}">${svg}</section>`);
  }
  const safeTitle = title.replace(/[<>&"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : '&quot;'
  );
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<title>${safeTitle}</title>
<style>
  @page { margin: 0; }
  body { margin: 0; padding: 24px 0; background: #e5e7eb; font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif; }
  .page { width: fit-content; margin: 0 auto 20px; background: #ffffff; box-shadow: 0 2px 12px rgba(0,0,0,.15); }
  .page svg { display: block; }
  @media print {
    body { padding: 0; background: #ffffff; }
    .page { margin: 0; box-shadow: none; page-break-after: always; }
    .page:last-child { page-break-after: auto; }
  }
</style>
</head>
<body>
${pages.join('\n')}
</body>
</html>
`;
}
