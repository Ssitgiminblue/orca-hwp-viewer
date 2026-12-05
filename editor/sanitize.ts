const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);/i;
const BLOCKED_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video'
]);

export function isSafeExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return SAFE_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

function isSafeSvgHref(value: string): 'internal' | 'data-image' | 'external' | 'unsafe' {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return 'internal';
  }
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return 'data-image';
  }
  if (isSafeExternalUrl(trimmed)) {
    return 'external';
  }
  return 'unsafe';
}

function rewriteScopedUrls(value: string, definedIds: Set<string>, idPrefix: string): string {
  return value.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g, (full, q: string, id: string) =>
    definedIds.has(id) ? `url(${q}#${idPrefix}${id}${q})` : full
  );
}

function sanitizeSvgWithDom(rawSvg: string, idPrefix?: string): string | null {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return null;
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() === 'parsererror' || doc.querySelector('parsererror')) {
    return null;
  }

  const definedIds = new Set<string>();
  const collectAndClean = (node: Element): void => {
    const children = Array.from(node.children);
    for (const child of children) {
      if (BLOCKED_TAGS.has(child.tagName.toLowerCase())) {
        child.remove();
        continue;
      }
      collectAndClean(child);
    }

    for (const attr of Array.from(node.attributes)) {
      const nameLower = attr.name.toLowerCase();
      if (nameLower.startsWith('on')) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (nameLower === 'id' && attr.value) {
        definedIds.add(attr.value);
      } else if (nameLower === 'href' || nameLower === 'xlink:href') {
        const verdict = isSafeSvgHref(attr.value);
        if (verdict === 'unsafe') {
          node.removeAttribute(attr.name);
        } else if (verdict === 'external' && node.tagName.toLowerCase() === 'a') {
          node.setAttribute('data-external-href', attr.value.trim());
          node.setAttribute('href', '#');
        }
      }
    }
  };

  collectAndClean(root);

  if (idPrefix && definedIds.size > 0) {
    const scopeWalk = (node: Element): void => {
      for (const attr of Array.from(node.attributes)) {
        const nameLower = attr.name.toLowerCase();
        if (nameLower === 'id' && definedIds.has(attr.value)) {
          node.setAttribute(attr.name, `${idPrefix}${attr.value}`);
        } else if (
          (nameLower === 'href' || nameLower === 'xlink:href') &&
          attr.value.startsWith('#')
        ) {
          const refId = attr.value.slice(1);
          if (definedIds.has(refId)) {
            node.setAttribute(attr.name, `#${idPrefix}${refId}`);
          }
        } else if (attr.value.includes('url(')) {
          const rewritten = rewriteScopedUrls(attr.value, definedIds, idPrefix);
          if (rewritten !== attr.value) {
            node.setAttribute(attr.name, rewritten);
          }
        }
      }
      if (node.tagName.toLowerCase() === 'style' && node.textContent?.includes('url(')) {
        node.textContent = rewriteScopedUrls(node.textContent, definedIds, idPrefix);
      }
      for (const child of Array.from(node.children)) {
        scopeWalk(child);
      }
    };
    scopeWalk(root);
  }

  return new XMLSerializer().serializeToString(root);
}

function sanitizeSvgFallback(rawSvg: string, idPrefix?: string): string {
  let out = rawSvg;
  for (const tag of BLOCKED_TAGS) {
    const pairRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    out = out.replace(pairRe, '').replace(selfRe, '');
  }
  out = out.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(
    /\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (full, dq: string | undefined, sq: string | undefined) => {
      const val = dq ?? sq ?? '';
      const verdict = isSafeSvgHref(val);
      if (verdict === 'unsafe') {
        return '';
      }
      if (verdict === 'external') {
        const escaped = val.trim().replace(/"/g, '&quot;');
        return ` href="#" data-external-href="${escaped}"`;
      }
      return full;
    }
  );

  if (idPrefix) {
    const definedIds = new Set<string>();
    for (const m of out.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/g)) {
      const id = m[1] ?? m[2];
      if (id) definedIds.add(id);
    }
    if (definedIds.size > 0) {
      out = out.replace(/\bid\s*=\s*("([^"]+)"|'([^']+)')/g, (full, _q, dq?: string, sq?: string) => {
        const id = dq ?? sq ?? '';
        if (!definedIds.has(id)) return full;
        const q = dq !== undefined ? '"' : "'";
        return `id=${q}${idPrefix}${id}${q}`;
      });
      out = out.replace(
        /\b((?:xlink:)?href\s*=\s*)(?:"(#([^"]+))"|'(#([^']+))')/g,
        (full, attrPrefix: string, _dFull, dqId?: string, _sFull?: string, sqId?: string) => {
          const refId = dqId ?? sqId ?? '';
          if (!definedIds.has(refId)) return full;
          const q = dqId !== undefined ? '"' : "'";
          return `${attrPrefix}${q}#${idPrefix}${refId}${q}`;
        }
      );
      out = rewriteScopedUrls(out, definedIds, idPrefix);
    }
  }

  return out;
}

/**
 * Strips executable markup, inline event handlers, and unsafe URI schemes from
 * rendered SVG strings while keeping internal `<defs>` refs, embedded images, and
 * safe external links marked via `data-external-href`. When `idPrefix` is given,
 * all internal `id`s and their `#id`/`url(#id)` references are scoped per page.
 */
export function sanitizeSvgMarkup(rawSvg: string, idPrefix?: string): string {
  const domResult = sanitizeSvgWithDom(rawSvg, idPrefix);
  if (domResult !== null) {
    return domResult;
  }
  return sanitizeSvgFallback(rawSvg, idPrefix);
}
