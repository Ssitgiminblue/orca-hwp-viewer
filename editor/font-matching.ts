import type { FontFaceRecord, FontFamilySummary } from '../shared/protocol';
import { normalizeKey } from '../shared/font-key';

const CROSS_ALIAS_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['hcrbatang', '함초롬바탕'],
  ['hcrdotum', '함초롬돋움'],
  ['haansoftbatang', '한컴바탕'],
  ['haansoftdotum', '한컴돋움'],
  ['malgungothic', '맑은고딕'],
  ['hancomgothic', '한컴고딕'],
  ['hansantteutdotum', '한컴산뜻돋움'],
  ['hymjre', 'hy견명조'],
  ['hysnrl', 'hy센스l'],
  ['hysm', 'hy신명조'],
  ['hygtre', 'hy견고딕']
];

/** Index canonical names and first-seen aliases in catalog order. */
export function indexFamilies(families: FontFamilySummary[]) {
  const index = new Map<string, FontFamilySummary>();
  for (const fam of families) {
    index.set(normalizeKey(fam.name), fam);
    for (const alias of fam.aliases) {
      const key = normalizeKey(alias);
      if (!index.has(key)) {
        index.set(key, fam);
      }
    }
  }
  return index;
}

/** Resolve direct names before trying bilingual aliases. */
export function lookupFamily(index: ReadonlyMap<string, FontFamilySummary>, name: string): FontFamilySummary | null {
  if (!name) return null;
  const key = normalizeKey(name);
  const direct = index.get(key);
  if (direct) return direct;

  for (const [a, b] of CROSS_ALIAS_PAIRS) {
    if (key === a) {
      const hit = index.get(b);
      if (hit) return hit;
    } else if (key === b) {
      const hit = index.get(a);
      if (hit) return hit;
    }
  }
  return null;
}

/** Prefer matching slant, then the closest weight. */
export function bestFace(family: FontFamilySummary | null, bold: boolean, italic: boolean): FontFaceRecord | null {
  if (!family || family.faces.length === 0) {
    return null;
  }
  const targetWeight = bold ? 700 : 400;
  let best: FontFaceRecord | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const face of family.faces) {
    const score =
      (face.italic === italic ? 0 : 1000) + Math.abs((face.weight || 400) - targetWeight);
    if (score < bestScore) {
      bestScore = score;
      best = face;
    }
  }
  return best;
}
