import { existsSync } from 'node:fs';
import { assert, mockHost, mountWorker, test } from 'orca/testing';
import type { FontCatalogResponse, FontChunkResponse } from '../shared/protocol';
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
