import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import '../shared/protocol';
import type {
  FontCatalogResponse,
  FontChunkResponse,
  FontFaceRecord,
  FontFamilySummary,
  FontSourceKind
} from '../shared/protocol';
import { FontByteCache } from './font-cache';
import { bestFace, indexFamilies, lookupFamily } from './font-matching';
import { repairTrueTypeFont } from './ttf-repair';
import { decodeBase64ToBytes, toExactArrayBuffer } from './utils';

const CHUNK_SIZE = 650 * 1024;
const MAX_RATE_LIMIT_RETRIES = 6;
const MAX_RAW_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_DOCUMENT_FACES_PER_FAMILY = 4;
const DEFAULT_OTF_MAX_FACES = 4;
const DEFAULT_OTF_MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024;

interface NativeOtfFontRequest {
  family?: string;
  bold?: boolean;
  italic?: boolean;
}

function needsIpcStreaming(source: FontSourceKind): boolean {
  return source === 'hancom' || source === 'custom';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestWithRetry<K extends 'fonts.catalog' | 'fonts.readChunk'>(
  method: K,
  input: K extends 'fonts.catalog' ? Record<string, never> : { id: string; offset: number; length: number }
): Promise<K extends 'fonts.catalog' ? FontCatalogResponse : FontChunkResponse> {
  let attempt = 0;
  for (;;) {
    try {
      // @ts-expect-error Typed by shared/protocol.ts PluginRequests
      return await orca.plugin.request(method, input, { timeoutMs: 30000 });
    } catch (error) {
      const err = error as { code?: string; retryAfterMs?: number };
      if (err?.code === 'rate_limited' && attempt < MAX_RATE_LIMIT_RETRIES) {
        attempt += 1;
        await delay(Math.max(150, Number(err.retryAfterMs ?? 450)) + 40);
        continue;
      }
      throw error;
    }
  }
}

export class HostFontLoader {
  private catalog: FontCatalogResponse = { families: [], scannedDirCount: 0, totalFaces: 0 };
  private aliasIndex = new Map<string, FontFamilySummary>();
  private faceCache = new Map<string, Promise<boolean>>();
  private loadedFaceIds = new Set<string>();
  private rawFaceBytes = new FontByteCache(MAX_RAW_CACHE_BYTES);
  private rawBytesPending = new Map<string, Promise<Uint8Array | null>>();
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  getCatalog(): FontCatalogResponse {
    return this.catalog;
  }

  async fetchCatalog(): Promise<FontCatalogResponse> {
    if (typeof orca === 'undefined' || !orca.plugin?.request) {
      return this.catalog;
    }
    try {
      const res = await requestWithRetry('fonts.catalog', {});
      this.catalog = res;
      this.aliasIndex = indexFamilies(res.families);
    } catch {
      // Keep empty catalog if worker is unavailable
    }
    return this.catalog;
  }

  findFamily(name: string): FontFamilySummary | null {
    return lookupFamily(this.aliasIndex, name);
  }

  findBestFace(familyName: string, bold = false, italic = false): FontFaceRecord | null {
    return bestFace(this.findFamily(familyName), bold, italic);
  }

  async loadRawFaceBytes(face: FontFaceRecord): Promise<Uint8Array | null> {
    if (this.disposed) {
      return null;
    }
    const cached = this.rawFaceBytes.get(face.id);
    if (cached) {
      return cached;
    }
    const pending = this.rawBytesPending.get(face.id);
    if (pending) {
      return pending;
    }

    const run = this.enqueue(async () => {
      if (this.disposed) {
        return null;
      }
      const bytes = await this.downloadFaceBytes(face);
      if (bytes && !this.disposed) {
        this.rawFaceBytes.set(face.id, bytes);
      }
      return bytes;
    }).finally(() => {
      this.rawBytesPending.delete(face.id);
    });

    this.rawBytesPending.set(face.id, run);
    return run;
  }

  async ensureFamilyLoaded(
    familyName: string,
    options?: { primaryOnly?: boolean; maxFaces?: number; extraAlias?: string }
  ): Promise<boolean> {
    const family = this.findFamily(familyName);
    if (!family || family.faces.length === 0) {
      return false;
    }

    const aliases = new Set<string>([family.name, ...family.aliases]);
    if (options?.extraAlias) {
      aliases.add(options.extraAlias);
    }
    if (familyName.trim()) {
      aliases.add(familyName.trim());
    }
    const aliasList = Array.from(aliases);

    const limit = options?.primaryOnly
      ? 1
      : typeof options?.maxFaces === 'number' && options.maxFaces > 0
        ? options.maxFaces
        : family.faces.length;
    const targets = family.faces.slice(0, limit);
    let anyLoaded = false;
    for (const face of targets) {
      if (this.disposed) break;
      const ok = await this.loadFace(face, aliasList);
      if (ok) anyLoaded = true;
    }
    return anyLoaded;
  }

  async ensureSecondaryWeightsLoaded(familyName: string): Promise<boolean> {
    const family = this.findFamily(familyName);
    if (!family || family.faces.length <= 1) {
      return false;
    }

    const aliases = Array.from(
      new Set([family.name, ...family.aliases, familyName.trim()].filter(Boolean))
    );

    let anyLoaded = false;
    for (let i = 1; i < family.faces.length; i++) {
      if (this.disposed) break;
      const ok = await this.loadFace(family.faces[i], aliases);
      if (ok) anyLoaded = true;
    }
    return anyLoaded;
  }

  async loadDocumentFonts(
    fontsUsed: readonly string[],
    onProgress?: (loadedFaces: number, totalFamilies: number, isFinal: boolean) => void
  ): Promise<number> {
    if (this.disposed || fontsUsed.length === 0) {
      return 0;
    }

    const matched: Array<{ requestedName: string; summary: FontFamilySummary }> = [];
    const seenFamily = new Set<string>();
    for (const rawName of fontsUsed) {
      const summary = this.findFamily(rawName);
      if (
        summary &&
        !seenFamily.has(summary.name) &&
        summary.faces.some((face) => needsIpcStreaming(face.source))
      ) {
        seenFamily.add(summary.name);
        matched.push({ requestedName: rawName, summary });
      }
    }

    if (matched.length === 0) {
      return 0;
    }

    let loadedCount = 0;
    for (const item of matched) {
      if (this.disposed) return loadedCount;
      const ok = await this.ensureFamilyLoaded(item.summary.name, {
        maxFaces: MAX_DOCUMENT_FACES_PER_FAMILY,
        extraAlias: item.requestedName
      });
      if (ok) loadedCount += 1;
    }

    onProgress?.(loadedCount, matched.length, true);
    return loadedCount;
  }

  async loadNativeOtfFontsForDocument(
    doc: HwpDocument,
    options?: { maxFaces?: number; maxDownloadBytes?: number; isCurrent?: () => boolean }
  ): Promise<number> {
    const isStale = (): boolean =>
      this.disposed || Boolean(options?.isCurrent && !options.isCurrent());
    if (isStale()) {
      return 0;
    }

    let requests: NativeOtfFontRequest[] = [];
    try {
      const raw = doc.getNativeOtfFontRequests();
      if (!raw) {
        return 0;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed) || parsed.length === 0) {
        return 0;
      }
      requests = parsed as NativeOtfFontRequest[];
    } catch {
      return 0;
    }

    const maxFaces = options?.maxFaces ?? DEFAULT_OTF_MAX_FACES;
    const maxDownloadBytes = options?.maxDownloadBytes ?? DEFAULT_OTF_MAX_DOWNLOAD_BYTES;
    const selectedFaces = this.selectNativeFaces(requests, maxFaces, maxDownloadBytes);
    const loadedByFaceId = new Map<string, Uint8Array>();
    for (const face of selectedFaces) {
      if (isStale()) {
        return 0;
      }
      const bytes = await this.loadRawFaceBytes(face);
      if (isStale()) {
        return 0;
      }
      if (bytes && bytes.byteLength > 0) {
        loadedByFaceId.set(face.id, bytes);
      }
    }

    if (loadedByFaceId.size === 0 || isStale()) {
      return 0;
    }

    try {
      const changed = doc.prepareNativeOtfFontFaces((reqJson: string) => {
        try {
          const req = JSON.parse(reqJson) as NativeOtfFontRequest;
          const face = this.matchNativeOtfFace(
            req,
            (candidate) => loadedByFaceId.has(candidate.id)
          );
          if (face) {
            const bytes = loadedByFaceId.get(face.id);
            if (bytes) {
              return { bytes, faceIndex: 0 };
            }
          }
        } catch {
          // Ignore malformed request JSON
        }
        return null;
      });
      return changed ? loadedByFaceId.size : 0;
    } catch {
      return 0;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.rawFaceBytes.clear();
    this.rawBytesPending.clear();
  }

  /** Select distinct faces in request order, charging only uncached bytes. */
  private selectNativeFaces(
    requests: NativeOtfFontRequest[],
    maxFaces: number,
    maxDownloadBytes: number
  ): FontFaceRecord[] {
    const selected = new Map<string, FontFaceRecord>();
    let remainingBytes = maxDownloadBytes;
    for (const req of requests) {
      if (selected.size >= maxFaces) break;
      const face = this.matchNativeOtfFace(req, (candidate) =>
        selected.has(candidate.id) || this.rawFaceBytes.has(candidate.id) ||
        Math.max(0, candidate.sizeBytes || 0) <= remainingBytes
      );
      if (!face || selected.has(face.id)) continue;
      selected.set(face.id, face);
      if (!this.rawFaceBytes.has(face.id)) {
        remainingBytes -= Math.max(0, face.sizeBytes || 0);
      }
    }
    return Array.from(selected.values());
  }

  private matchNativeOtfFace(
    request: NativeOtfFontRequest,
    accept: (face: FontFaceRecord) => boolean
  ): FontFaceRecord | null {
    const candidates = (request.family ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const candidate of candidates) {
      const face = this.findBestFace(candidate, Boolean(request.bold), Boolean(request.italic));
      if (face && accept(face)) {
        return face;
      }
    }
    return null;
  }

  private loadFace(face: FontFaceRecord, aliases: string[]): Promise<boolean> {
    if (!needsIpcStreaming(face.source)) {
      this.loadedFaceIds.add(face.id);
      return Promise.resolve(true);
    }
    if (this.loadedFaceIds.has(face.id)) {
      return Promise.resolve(true);
    }
    const existing = this.faceCache.get(face.id);
    if (existing) {
      return existing;
    }

    const run = (async () => {
      if (this.disposed || typeof FontFace === 'undefined' || typeof document === 'undefined') {
        return false;
      }
      const bytes = await this.loadRawFaceBytes(face);
      if (!bytes || this.disposed) {
        return false;
      }
      const registered = await this.registerFontAliases(bytes, face, aliases);
      if (registered) {
        this.loadedFaceIds.add(face.id);
      }
      return registered;
    })();

    this.faceCache.set(face.id, run);
    return run;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async downloadFaceBytes(face: FontFaceRecord): Promise<Uint8Array | null> {
    try {
      let offset = 0;
      let totalBytes = face.sizeBytes;
      let buffer: Uint8Array | null = totalBytes > 0 ? new Uint8Array(totalBytes) : null;

      for (;;) {
        if (this.disposed) return null;
        const res = await requestWithRetry('fonts.readChunk', {
          id: face.id,
          offset,
          length: CHUNK_SIZE
        });
        totalBytes = res.totalBytes;
        if (!buffer) {
          buffer = new Uint8Array(totalBytes);
        }
        const chunk = decodeBase64ToBytes(res.chunkBase64);
        if (chunk.byteLength > 0 && offset + chunk.byteLength <= buffer.byteLength) {
          buffer.set(chunk, offset);
        }
        offset += chunk.byteLength;
        if (res.done || chunk.byteLength === 0 || offset >= totalBytes) {
          break;
        }
      }
      return buffer;
    } catch {
      return null;
    }
  }

  private async registerFontAliases(
    bytes: Uint8Array,
    face: FontFaceRecord,
    aliases: string[]
  ): Promise<boolean> {
    const descriptor: FontFaceDescriptors = {
      weight: String(face.weight || 400),
      style: face.italic ? 'italic' : 'normal'
    };

    let registered = 0;
    // Keep the original glyph data for rhwp when repairing the browser copy.
    const repairCopy = bytes.slice();
    repairTrueTypeFont(repairCopy);
    const ab = toExactArrayBuffer(repairCopy);

    for (const alias of aliases) {
      if (!alias) continue;
      try {
        const ff = new FontFace(alias, ab, descriptor);
        await ff.load();
        const fonts = document.fonts as FontFaceSet & { add(font: FontFace): unknown };
        fonts.add(ff);
        registered += 1;
      } catch {
        // If Chromium OTS rejects this legacy font binary, avoid retrying duplicate base64 loads
        if (registered === 0) {
          break;
        }
      }
    }
    return registered > 0;
  }
}
