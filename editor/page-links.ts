import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { HitTestResponse } from './types';
import { parseJsonSafe } from './engine';
import { isSafeExternalUrl } from './sanitize';

/** Resolve a page hit to a supported external hyperlink. */
export function resolvePageLink(
  doc: Pick<HwpDocument, 'hitTest' | 'getHyperlinkContext'>,
  coords: { pageIndex: number; x: number; y: number }
): string | null {
  try {
    const rawHit = doc.hitTest(coords.pageIndex, coords.x, coords.y);
    const hit = parseJsonSafe<HitTestResponse | null>(rawHit, null);
    if (!hit) {
      return null;
    }
    const target = {
      section: Number(hit.sectionIndex ?? 0),
      para: Number(hit.cellParaIndex ?? hit.paragraphIndex ?? 0),
      charOffset: Number(hit.charOffset ?? 0),
      cellPath: Array.isArray(hit.cellPath) ? hit.cellPath : []
    };
    const rawCtx = doc.getHyperlinkContext(JSON.stringify(target));
    const ctx = parseJsonSafe<{
      links?: Array<{ start?: number; end?: number; uri?: string; url?: string }>;
    } | null>(rawCtx, null);
    const links = ctx?.links;
    if (!Array.isArray(links) || links.length === 0) {
      return null;
    }
    const match = links.find(
      (l) =>
        typeof l.start === 'number' &&
        typeof l.end === 'number' &&
        target.charOffset >= l.start &&
        target.charOffset < l.end
    );
    if (!match) {
      return null;
    }
    const externalUrl = (match.uri ?? match.url ?? '').trim();
    return isSafeExternalUrl(externalUrl) ? externalUrl : null;
  } catch {
    // Hit tests outside a text run may fail.
    return null;
  }
}
