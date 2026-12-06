import { assert, test } from 'orca/testing';
import type { FontFaceRecord, FontFamilySummary } from '../shared/protocol';
import { FontByteCache } from './font-cache';
import { HostFontLoader } from './font-loader';
import type { HwpDocument } from './vendor/rhwp/rhwp.js';

test('raw font cache refreshes reads and bounds retained bytes', () => {
  const cache = new FontByteCache(4);
  const bytes = Uint8Array.of(1, 2);
  cache.set('first', bytes);
  cache.set('second', bytes);
  assert.equal(cache.get('first'), bytes);
  cache.set('third', bytes);
  assert.equal(cache.has('second'), false);
  cache.set('first', new Uint8Array(5));
  assert.equal(cache.get('first'), bytes);
  cache.set('third', Uint8Array.of(3));
  cache.set('fourth', Uint8Array.of(4));
  assert.ok(cache.has('first'));
  cache.clear();
  cache.set('full', new Uint8Array(4));
  assert.ok(cache.has('full'));
  assert.equal(cache.has('third'), false);
});

/** Provide a synthetic catalog and one identifiable byte per streamed face. */
async function withLoader(run: (loader: HostFontLoader, reads: string[]) => Promise<void>) {
  const family = '함초롬바탕';
  const face = (id: string, weight: number, italic = false): FontFaceRecord => ({
    id, family, aliases: [], weight, italic, sizeBytes: 1, source: 'custom'
  });
  const faces = [face('regular', 400), face('bold', 650), face('italic', 400, true)];
  const summary: FontFamilySummary = { name: family, aliases: ['Catalog Alias'], faces, source: 'custom' };
  const reads: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'orca');
  Object.defineProperty(globalThis, 'orca', { configurable: true, value: { plugin: {
    async request(method: string, input: { id: string }) {
      if (method === 'fonts.catalog') return { families: [summary], scannedDirCount: 1, totalFaces: 3 };
      reads.push(input.id);
      const index = faces.findIndex((candidate) => candidate.id === input.id);
      return { chunkBase64: btoa(String.fromCharCode(index + 1)), totalBytes: 1, done: true };
    }
  } } });
  const loader = new HostFontLoader();
  try {
    await loader.fetchCatalog();
    await run(loader, reads);
  } finally {
    loader.dispose();
    if (previous) Object.defineProperty(globalThis, 'orca', previous);
    else Reflect.deleteProperty(globalThis, 'orca');
  }
}

test('loader resolves bilingual and catalog aliases before scoring weight and slant', async () => {
  await withLoader(async (loader) => {
    assert.equal(loader.findFamily('HCR Batang')?.name, '함초롬바탕');
    assert.equal(loader.findFamily('catalog ALIAS')?.name, '함초롬바탕');
    assert.equal(loader.findFamily('Missing'), null);
    assert.equal(loader.findBestFace('HCR Batang')?.id, 'regular');
    assert.equal(loader.findBestFace('HCR Batang', true)?.id, 'bold');
    assert.equal(loader.findBestFace('HCR Batang', true, true)?.id, 'italic');
  });
});

test('native OTF registration honors declared families, deduplication and download budgets', async () => {
  await withLoader(async (loader, reads) => {
    const requests = [
      { family: 'Missing' },
      { family: 'Missing, HCR Batang', bold: true },
      { family: 'Catalog Alias', bold: true },
      { family: 'Catalog Alias', italic: true }
    ];
    let resolved: Array<number | null> = [];
    const doc = {
      getNativeOtfFontRequests: () => JSON.stringify(requests),
      prepareNativeOtfFontFaces(resolve: (json: string) => { bytes: Uint8Array } | null) {
        resolved = requests.map((request) => resolve(JSON.stringify(request))?.bytes[0] ?? null);
        return true;
      }
    } as unknown as HwpDocument;
    assert.equal(await loader.loadNativeOtfFontsForDocument(doc, { maxDownloadBytes: 1 }), 1);
    assert.deepEqual(resolved, [null, 2, 2, null]);
    assert.equal(await loader.loadNativeOtfFontsForDocument(doc, { maxFaces: 1 }), 1);
    assert.deepEqual(resolved, [null, 2, 2, null]);
    assert.equal(await loader.loadNativeOtfFontsForDocument(doc, { maxDownloadBytes: 1 }), 2);
    assert.deepEqual(resolved, [null, 2, 2, 3]);
    assert.deepEqual(reads, ['bold', 'italic']);
  });
});

test('loadNativeOtfFontsForDocument aborts without registering faces if isCurrent flips false mid-download', async () => {
  const family = '함초롬바탕';
  const face: FontFaceRecord = {
    id: 'regular',
    family,
    aliases: [],
    weight: 400,
    italic: false,
    sizeBytes: 1,
    source: 'custom'
  };
  const summary: FontFamilySummary = { name: family, aliases: [], faces: [face], source: 'custom' };
  let releaseChunk!: () => void;
  const chunkPaused = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  let chunkStarted!: () => void;
  const waitingForChunk = new Promise<void>((resolve) => {
    chunkStarted = resolve;
  });

  const previous = Object.getOwnPropertyDescriptor(globalThis, 'orca');
  Object.defineProperty(globalThis, 'orca', {
    configurable: true,
    value: {
      plugin: {
        async request(method: string) {
          if (method === 'fonts.catalog') {
            return { families: [summary], scannedDirCount: 1, totalFaces: 1 };
          }
          chunkStarted();
          await chunkPaused;
          return { chunkBase64: btoa('A'), totalBytes: 1, done: true };
        }
      }
    }
  });

  const loader = new HostFontLoader();
  try {
    await loader.fetchCatalog();
    let current = true;
    let prepareCalls = 0;
    const doc = {
      getNativeOtfFontRequests: () => JSON.stringify([{ family }]),
      prepareNativeOtfFontFaces() {
        prepareCalls += 1;
        return true;
      }
    } as unknown as HwpDocument;

    const loadPromise = loader.loadNativeOtfFontsForDocument(doc, {
      isCurrent: () => current
    });
    await waitingForChunk;
    current = false;
    releaseChunk();

    assert.equal(await loadPromise, 0);
    assert.equal(prepareCalls, 0);
  } finally {
    loader.dispose();
    if (previous) Object.defineProperty(globalThis, 'orca', previous);
    else Reflect.deleteProperty(globalThis, 'orca');
  }
});
