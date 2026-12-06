import { open } from 'node:fs/promises';
import type { OrcaWorkerApi } from 'orca/worker';
import '../shared/protocol';
import type { FontChunkRequest, FontChunkResponse } from '../shared/protocol';
import { scanInstalledFonts, type FontScanResult } from './font-scanner';

const MAX_CHUNK_BYTES = 650 * 1024; // ~888 KB as base64, safely under 1 MiB JSON reply limit

function makeHostError(code: 'invalid_params' | 'action_failed', message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export default function activate(orca: OrcaWorkerApi): void {
  let cachedScan: FontScanResult | null = null;
  let scanPromise: Promise<FontScanResult> | null = null;
  let scanRevision = 0;

  const ensureScanned = async (): Promise<FontScanResult> => {
    if (cachedScan) {
      return cachedScan;
    }
    if (!scanPromise) {
      const rev = scanRevision;
      const currentPromise = (async () => {
        let extraDirs = '';
        try {
          const val = await orca.settings.get('extraFontDirs');
          if (typeof val === 'string') {
            extraDirs = val;
          }
        } catch {
          // Proceed with built-in font paths if settings:own is not yet read
        }
        const result = await scanInstalledFonts(extraDirs);
        if (rev === scanRevision) {
          cachedScan = result;
          orca.log(
            `[fonts] scanned ${result.catalog.scannedDirCount} dir(s), ${result.catalog.families.length} families (${result.catalog.totalFaces} faces)`
          );
        }
        return result;
      })().finally(() => {
        if (scanPromise === currentPromise) {
          scanPromise = null;
        }
      });
      scanPromise = currentPromise;
    }

    const revAtCall = scanRevision;
    const result = await scanPromise;
    if (revAtCall !== scanRevision || cachedScan !== result) {
      return ensureScanned();
    }
    return result;
  };

  try {
    orca.settings.onDidChange(({ key }) => {
      if (key === 'extraFontDirs') {
        scanRevision += 1;
        cachedScan = null;
        scanPromise = null;
      }
    });
  } catch {
    // Ignore when settings listener is unavailable
  }

  orca.panels.handle('fonts.catalog', async () => {
    const scan = await ensureScanned();
    return scan.catalog;
  });

  orca.panels.handle('fonts.readChunk', async (input): Promise<FontChunkResponse> => {
    const req = (input ?? {}) as Partial<FontChunkRequest>;
    if (typeof req.id !== 'string' || !req.id) {
      throw makeHostError('invalid_params', 'font id is required');
    }

    const scan = await ensureScanned();
    const loc = scan.filesById.get(req.id);
    if (!loc) {
      throw makeHostError('invalid_params', `unknown font id: ${req.id}`);
    }

    const offset = Math.max(0, Math.floor(Number(req.offset ?? 0)));
    if (!Number.isFinite(offset) || offset > loc.sizeBytes) {
      throw makeHostError('invalid_params', 'offset out of range');
    }

    const requestedLen = Math.floor(Number(req.length ?? MAX_CHUNK_BYTES));
    const clampedLen = Math.max(1, Math.min(MAX_CHUNK_BYTES, requestedLen));
    const toRead = Math.min(clampedLen, loc.sizeBytes - offset);

    if (toRead === 0) {
      return {
        id: req.id,
        offset,
        chunkBase64: '',
        totalBytes: loc.sizeBytes,
        done: true
      };
    }

    let fh;
    try {
      fh = await open(loc.filePath, 'r');
      const buf = Buffer.allocUnsafe(toRead);
      const res = await fh.read(buf, 0, toRead, offset);
      const slice = buf.subarray(0, res.bytesRead);
      return {
        id: req.id,
        offset,
        chunkBase64: slice.toString('base64'),
        totalBytes: loc.sizeBytes,
        done: offset + slice.length >= loc.sizeBytes
      };
    } catch (error) {
      throw makeHostError(
        'action_failed',
        `failed to read font file: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      await fh?.close();
    }
  });
}
