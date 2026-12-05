import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir, platform as osPlatform } from 'node:os';
import { extname, join, posix, win32 } from 'node:path';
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

export interface SearchRootEnv {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  listDirs?: (path: string) => string[];
}

function defaultListSubdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function pushUniqueRoot(
  roots: SearchRoot[],
  seen: Set<string>,
  dir: string,
  source: FontSourceKind,
  platform: NodeJS.Platform
): void {
  const pathMod = platform === 'win32' ? win32 : posix;
  const trimmed = dir.trim();
  if (!trimmed) return;
  const normalized = pathMod.normalize(trimmed);
  const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
  if (seen.has(key)) return;
  seen.add(key);
  roots.push({ dir: normalized, source });
}

export function getSearchRoots(extraFontDirsRaw = '', opts: SearchRootEnv = {}): SearchRoot[] {
  const platform = opts.platform ?? osPlatform();
  const homeDir = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const checkExists = opts.exists ?? existsSync;
  const listDirs = opts.listDirs ?? defaultListSubdirs;
  const pathMod = platform === 'win32' ? win32 : posix;

  const roots: SearchRoot[] = [];
  const seen = new Set<string>();
  const add = (dir: string, source: FontSourceKind) =>
    pushUniqueRoot(roots, seen, dir, source, platform);

  if (platform === 'darwin') {
    add('/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install', 'hancom');
    add('/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Hwp', 'hancom');
    add('/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/All', 'hancom');
    add(pathMod.join(homeDir, 'Library', 'Fonts'), 'user');
    add('/Library/Fonts', 'system');
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || pathMod.join(homeDir, 'AppData', 'Local');
    add(pathMod.join(localAppData, 'Microsoft', 'Windows', 'Fonts'), 'user');

    const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
    add(pathMod.join(systemRoot, 'Fonts'), 'system');

    const baseCandidates = [
      env['ProgramFiles(x86)'],
      env.ProgramFiles,
      env['CommonProgramFiles(x86)'],
      env.CommonProgramFiles,
      env.ProgramData
    ];
    const seenBases = new Set<string>();
    for (const rawBase of baseCandidates) {
      const base = rawBase?.trim();
      if (!base) continue;
      const normalizedBase = pathMod.normalize(base);
      const baseKey = normalizedBase.toLowerCase();
      if (seenBases.has(baseKey)) continue;
      seenBases.add(baseKey);

      const hncDir = pathMod.join(normalizedBase, 'Hnc');
      if (!checkExists(hncDir)) continue;

      const directTtf = pathMod.join(hncDir, 'Shared', 'TTF');
      if (checkExists(directTtf)) {
        add(directTtf, 'hancom');
      }

      for (const sub1 of listDirs(hncDir)) {
        const dir1 = pathMod.join(hncDir, sub1);
        const ttf1 = pathMod.join(dir1, 'Shared', 'TTF');
        if (checkExists(ttf1)) {
          add(ttf1, 'hancom');
        }
        for (const sub2 of listDirs(dir1)) {
          const ttf2 = pathMod.join(dir1, sub2, 'Shared', 'TTF');
          if (checkExists(ttf2)) {
            add(ttf2, 'hancom');
          }
        }
      }
    }
  } else {
    add(pathMod.join(homeDir, '.local', 'share', 'fonts'), 'user');
    add(pathMod.join(homeDir, '.fonts'), 'user');
    add('/usr/local/share/fonts', 'system');
    add('/usr/share/fonts', 'system');
  }

  const extra = extraFontDirsRaw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const dir of extra) {
    const isHomeRel = dir.startsWith('~/') || (platform === 'win32' && dir.startsWith('~\\'));
    const expanded = isHomeRel ? pathMod.join(homeDir, dir.slice(2)) : pathMod.resolve(dir);
    add(expanded, 'custom');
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

export async function scanInstalledFonts(
  extraFontDirsRaw = '',
  opts: SearchRootEnv = {}
): Promise<FontScanResult> {
  const checkExists = opts.exists ?? existsSync;
  const roots = getSearchRoots(extraFontDirsRaw, opts);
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
    if (!checkExists(root.dir)) {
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
