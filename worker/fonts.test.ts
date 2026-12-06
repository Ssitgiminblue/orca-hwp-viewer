import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, mockHost, mountWorker, test } from 'orca/testing';
import type { OrcaWorkerApi } from 'orca/worker';
import type { FontCatalogResponse, FontChunkResponse } from '../shared/protocol';
import { getSearchRoots } from './font-scanner';
import * as workerModule from './index';
import { parseFontMetadataFromFile } from './ttf-parser';

const HANCOM_BATANG_PATH =
  '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install/HANBatang.ttf';
const HANCOM_DOTUM_PATH =
  '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install/HANDotum.ttf';
const HANCOM_HYMJRE_PATH =
  '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Hwp/HYMJRE.TTF';

test('parses Korean and English OpenType metadata from local Hancom TTF files', async () => {
  if (!existsSync(HANCOM_BATANG_PATH)) {
    return;
  }
  const batang = await parseFontMetadataFromFile(HANCOM_BATANG_PATH);
  assert.ok(batang !== null);
  assert.equal(batang.family, '함초롬바탕');
  assert.ok(batang.aliases.includes('HCR Batang'));
  assert.equal(batang.weight, 400);
  assert.equal(batang.italic, false);

  if (existsSync(HANCOM_DOTUM_PATH)) {
    const dotum = await parseFontMetadataFromFile(HANCOM_DOTUM_PATH);
    assert.ok(dotum !== null);
    assert.equal(dotum.family, '함초롬돋움');
  }

  if (existsSync(HANCOM_HYMJRE_PATH)) {
    const hymj = await parseFontMetadataFromFile(HANCOM_HYMJRE_PATH);
    assert.ok(hymj !== null);
    assert.equal(hymj.family, 'HY견명조');
  }
});

test('worker serves installed Hancom font catalog and binary chunks with validation', async () => {
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: { extraFontDirs: '' }
  });
  const worker = await mountWorker(workerModule, { host });

  try {
    const catalog = (await worker.request('fonts.catalog', {})) as FontCatalogResponse;
    assert.ok(Array.isArray(catalog.families));
    assert.equal(typeof catalog.scannedDirCount, 'number');
    assert.ok(catalog.scannedDirCount >= 0);
    assert.equal('scannedDirs' in (catalog as unknown as Record<string, unknown>), false);

    if (existsSync(HANCOM_BATANG_PATH)) {
      assert.ok(catalog.families.length > 0);
      const batangFam = catalog.families.find((f) => f.name === '함초롬바탕');
      assert.ok(batangFam !== undefined);
      assert.ok(batangFam.faces.length >= 1);

      const face = batangFam.faces[0];
      const chunkRes = (await worker.request('fonts.readChunk', {
        id: face.id,
        offset: 0,
        length: 65536
      })) as FontChunkResponse;
      assert.equal(chunkRes.id, face.id);
      assert.equal(chunkRes.offset, 0);
      assert.equal(chunkRes.totalBytes, face.sizeBytes);
      const bytes = Buffer.from(chunkRes.chunkBase64, 'base64');
      assert.equal(bytes.length, 65536);
      const sfnt = bytes.readUInt32BE(0);
      assert.ok(sfnt === 0x00010000 || sfnt === 0x4f54544f || sfnt === 0x74727565);
    }

    await assert.rejects(
      () =>
        worker.request('fonts.readChunk', {
          id: 'nonexistent-font-id',
          offset: 0,
          length: 1024
        }),
      (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
    );
  } finally {
    await worker.deactivate();
  }
});

test('getSearchRoots resolves macOS, Windows, and Linux font directories in expected priority order', () => {
  // 1. macOS
  const macRoots = getSearchRoots('/opt/extra-fonts, ~/MyFonts', {
    platform: 'darwin',
    homeDir: '/home/sample'
  });
  assert.deepEqual(macRoots, [
    { dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install', source: 'hancom' },
    { dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Hwp', source: 'hancom' },
    { dir: '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/All', source: 'hancom' },
    { dir: '/home/sample/Library/Fonts', source: 'user' },
    { dir: '/Library/Fonts', source: 'system' },
    { dir: '/System/Library/Fonts/Supplemental', source: 'system' },
    { dir: '/opt/extra-fonts', source: 'custom' },
    { dir: '/home/sample/MyFonts', source: 'custom' }
  ]);

  // 2. Windows: user + system before discovered Hancom Office nested TTF paths, deduplicated
  const winExisting = new Set([
    'c:\\program files (x86)\\hnc',
    'c:\\program files (x86)\\hnc\\office 2024\\hoffice130\\shared\\ttf',
    'c:\\program files (x86)\\common files\\hnc',
    'c:\\program files (x86)\\common files\\hnc\\shared\\ttf'
  ]);
  const winDirs: Record<string, string[]> = {
    'C:\\Program Files (x86)\\Hnc': ['Office 2024'],
    'C:\\Program Files (x86)\\Hnc\\Office 2024': ['HOffice130'],
    'C:\\Program Files (x86)\\Common Files\\Hnc': ['Shared']
  };
  const winRoots = getSearchRoots('D:\\StudioFonts, C:\\Windows\\Fonts, ~\\LocalFonts', {
    platform: 'win32',
    homeDir: 'C:\\SampleUsers\\demo',
    env: {
      LOCALAPPDATA: 'C:\\SampleUsers\\demo\\AppData\\Local',
      SystemRoot: 'C:\\Windows',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      'CommonProgramFiles(x86)': 'C:\\Program Files (x86)\\Common Files'
    },
    exists: (p) => winExisting.has(p.toLowerCase()),
    listDirs: (p) => winDirs[p] ?? []
  });
  assert.deepEqual(winRoots, [
    { dir: 'C:\\SampleUsers\\demo\\AppData\\Local\\Microsoft\\Windows\\Fonts', source: 'user' },
    { dir: 'C:\\Windows\\Fonts', source: 'system' },
    { dir: 'C:\\Program Files (x86)\\Hnc\\Office 2024\\HOffice130\\Shared\\TTF', source: 'hancom' },
    { dir: 'C:\\Program Files (x86)\\Common Files\\Hnc\\Shared\\TTF', source: 'hancom' },
    { dir: 'D:\\StudioFonts', source: 'custom' },
    { dir: 'C:\\SampleUsers\\demo\\LocalFonts', source: 'custom' }
  ]);

  // 3. Linux
  const linuxRoots = getSearchRoots('', {
    platform: 'linux',
    homeDir: '/home/sample'
  });
  assert.deepEqual(linuxRoots, [
    { dir: '/home/sample/.local/share/fonts', source: 'user' },
    { dir: '/home/sample/.fonts', source: 'user' },
    { dir: '/usr/local/share/fonts', source: 'system' },
    { dir: '/usr/share/fonts', source: 'system' }
  ]);
});

test('rejects a truncated name table even when its family record fits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'font-metadata-'));
  const path = join(dir, 'synthetic.ttf');
  try {
    const nameOffset = 28;
    const nameSize = 19;
    const bytes = Buffer.alloc(nameOffset + nameSize);
    bytes.writeUInt32BE(0x00010000, 0);
    bytes.writeUInt16BE(1, 4);
    bytes.write('name', 12);
    bytes.writeUInt32BE(nameOffset, 20);
    bytes.writeUInt32BE(nameSize, 24);
    bytes.writeUInt16BE(1, nameOffset + 2); // One Macintosh family record.
    bytes.writeUInt16BE(18, nameOffset + 4);
    bytes.writeUInt16BE(1, nameOffset + 6);
    bytes.writeUInt16BE(1, nameOffset + 12);
    bytes.writeUInt16BE(1, nameOffset + 14);
    bytes.write('A', nameOffset + 18);
    await writeFile(path, bytes);
    assert.equal((await parseFontMetadataFromFile(path))?.family, 'A');

    bytes.writeUInt32BE(nameSize + 1, 24);
    await writeFile(path, bytes);
    assert.equal(await parseFontMetadataFromFile(path), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function buildMinimalTtf(familyName: string): Buffer {
  const nameBytes = Buffer.from(familyName, 'ascii');
  const nameOffset = 28;
  const nameSize = 18 + nameBytes.length;
  const bytes = Buffer.alloc(nameOffset + nameSize);
  bytes.writeUInt32BE(0x00010000, 0);
  bytes.writeUInt16BE(1, 4);
  bytes.write('name', 12);
  bytes.writeUInt32BE(nameOffset, 20);
  bytes.writeUInt32BE(nameSize, 24);
  bytes.writeUInt16BE(1, nameOffset + 2); // One Macintosh family record.
  bytes.writeUInt16BE(18, nameOffset + 4);
  bytes.writeUInt16BE(1, nameOffset + 6);
  bytes.writeUInt16BE(1, nameOffset + 12);
  bytes.writeUInt16BE(nameBytes.length, nameOffset + 14);
  nameBytes.copy(bytes, nameOffset + 18);
  return bytes;
}

test('extraFontDirs change during in-flight scan discards stale result instead of caching it', async () => {
  const dirA = await mkdtemp(join(tmpdir(), 'font-scan-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'font-scan-b-'));
  try {
    await writeFile(join(dirA, 'alpha.ttf'), buildMinimalTtf('SyntheticRevAlpha'));
    await writeFile(join(dirB, 'beta.ttf'), buildMinimalTtf('SyntheticRevBeta'));

    let currentExtraDirs = dirA;
    let settingsGetCount = 0;
    let onChangeListener: ((event: { key: string }) => void) | null = null;
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();

    const fakeOrca = {
      log: () => {},
      settings: {
        async get(key: string) {
          if (key !== 'extraFontDirs') return undefined;
          settingsGetCount += 1;
          const value = currentExtraDirs;
          if (settingsGetCount === 1) {
            // Flip extraFontDirs immediately after first read so the first scan is superseded mid-flight.
            queueMicrotask(() => {
              currentExtraDirs = dirB;
              onChangeListener?.({ key: 'extraFontDirs' });
            });
          }
          return value;
        },
        onDidChange(listener: (event: { key: string }) => void) {
          onChangeListener = listener;
          return { dispose() {} };
        }
      },
      panels: {
        handle(name: string, fn: (input: unknown) => Promise<unknown>) {
          handlers.set(name, fn);
        }
      }
    } as unknown as OrcaWorkerApi;

    workerModule.default(fakeOrca);
    const handleCatalog = handlers.get('fonts.catalog');
    assert.ok(handleCatalog !== undefined);

    const firstCatalog = (await handleCatalog({})) as FontCatalogResponse;
    assert.equal(settingsGetCount, 2);
    assert.ok(firstCatalog.families.some((f) => f.name === 'SyntheticRevBeta'));
    assert.equal(
      firstCatalog.families.some((f) => f.name === 'SyntheticRevAlpha'),
      false
    );
    assert.equal(typeof firstCatalog.scannedDirCount, 'number');
    assert.equal('scannedDirs' in (firstCatalog as unknown as Record<string, unknown>), false);

    // Subsequent catalog call must return the cached post-change scan without rescanning.
    const secondCatalog = (await handleCatalog({})) as FontCatalogResponse;
    assert.equal(settingsGetCount, 2);
    assert.ok(secondCatalog.families.some((f) => f.name === 'SyntheticRevBeta'));
    assert.equal(
      secondCatalog.families.some((f) => f.name === 'SyntheticRevAlpha'),
      false
    );
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});
