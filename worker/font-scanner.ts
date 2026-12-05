import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type {
  FontCatalogResponse,
  FontFaceRecord,
  FontFamilySummary,
  FontSourceKind
} from '../shared/protocol';
import { parseFontMetadataFromFile } from './ttf-parser';

export interface InternalFontLocation {
  filePath: string;
  sizeBytes: number;
  record: FontFaceRecord;
}

export interface FontScanResult {
  catalog: FontCatalogResponse;
  filesById: Map<string, InternalFontLocation>;
}

interface SearchRoot {
  dir: string;
  source: FontSourceKind;
}

const FONT_EXTENSIONS = new Set(['.ttf', '.otf']);
const PRIORITY_FAMILIES = [
  '함초롬바탕',
  '함초롬돋움',
  '한컴바탕',
  '한컴돋움',
  '한컴 고딕',
  '한컴 산뜻돋움',
  '맑은 고딕',
  'HY견명조',
  'HY신명조',
  'HY중고딕',
  'HY헤드라인M'
];

function normalizeKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '');
}

function getSearchRoots(extraFontDirsRaw: string): SearchRoot[] {
  const roots: SearchRoot[] = [
    {
      dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install',
      source: 'hancom'
    },
    {
      dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Hwp',
      source: 'hancom'
    },
    {
      dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/All',
      source: 'hancom'
    },
    {
      dir: join(homedir(), 'Library', 'Fonts'),
      source: 'user'
    },
    {
      dir: '/Library/Fonts',
      source: 'system'
    }
  ];

  const extra = extraFontDirsRaw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const dir of extra) {
    const expanded = dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : resolve(dir);
    roots.push({ dir: expanded, source: 'custom' });
  }

  return roots;
}

async function collectFontFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 2 || !existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === 'notice') {
        continue;
      }
      files.push(...(await collectFontFiles(full, depth + 1)));
    } else if (entry.isFile() && FONT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

function priorityRank(familyName: string): number {
  const idx = PRIORITY_FAMILIES.indexOf(familyName);
  return idx === -1 ? PRIORITY_FAMILIES.length : idx;
}

function sourceRank(source: FontSourceKind): number {
  switch (source) {
    case 'hancom':
      return 0;
    case 'custom':
      return 1;
    case 'user':
      return 2;
    case 'system':
      return 3;
  }
}

export async function scanInstalledFonts(extraFontDirsRaw = ''): Promise<FontScanResult> {
  const roots = getSearchRoots(extraFontDirsRaw);
  const scannedDirs: string[] = [];
  const filesById = new Map<string, InternalFontLocation>();
  const dedupFaces = new Set<string>();
  const familiesMap = new Map<
    string,
    {
      name: string;
      aliases: Set<string>;
      source: FontSourceKind;
      faces: FontFaceRecord[];
    }
  >();

  for (const root of roots) {
    if (!existsSync(root.dir)) {
      continue;
    }
    scannedDirs.push(root.dir);
    const files = await collectFontFiles(root.dir);
    const parsedList = await Promise.all(
      files.map(async (filePath) => ({
        filePath,
        meta: await parseFontMetadataFromFile(filePath)
      }))
    );

    for (const item of parsedList) {
      const meta = item.meta;
      if (!meta) {
        continue;
      }

      const famKey = normalizeKey(meta.family);
      const faceKey = `${famKey}:${meta.weight}:${meta.italic ? 1 : 0}`;
      if (dedupFaces.has(faceKey)) {
        continue;
      }
      dedupFaces.add(faceKey);

      const id = createHash('sha1')
        .update(`${item.filePath}:${meta.sizeBytes}`)
        .digest('hex')
        .slice(0, 12);

      const record: FontFaceRecord = {
        id,
        family: meta.family,
        aliases: meta.aliases,
        weight: meta.weight,
        italic: meta.italic,
        sizeBytes: meta.sizeBytes,
        source: root.source
      };

      filesById.set(id, {
        filePath: item.filePath,
        sizeBytes: meta.sizeBytes,
        record
      });

      let group = familiesMap.get(famKey);
      if (!group) {
        group = {
          name: meta.family,
          aliases: new Set(meta.aliases),
          source: root.source,
          faces: []
        };
        familiesMap.set(famKey, group);
      } else {
        for (const alias of meta.aliases) {
          group.aliases.add(alias);
        }
      }
      group.faces.push(record);
    }
  }

  const families: FontFamilySummary[] = Array.from(familiesMap.values()).map((g) => {
    g.faces.sort((a, b) => {
      if (a.italic !== b.italic) return a.italic ? 1 : -1;
      return Math.abs(a.weight - 400) - Math.abs(b.weight - 400);
    });
    return {
      name: g.name,
      aliases: Array.from(g.aliases),
      source: g.source,
      faces: g.faces
    };
  });

  families.sort((a, b) => {
    const sr = sourceRank(a.source) - sourceRank(b.source);
    if (sr !== 0) return sr;
    const pr = priorityRank(a.name) - priorityRank(b.name);
    if (pr !== 0) return pr;
    return a.name.localeCompare(b.name, 'ko');
  });

  return {
    catalog: {
      families,
      scannedDirs,
      totalFaces: filesById.size
    },
    filesById
  };
}
