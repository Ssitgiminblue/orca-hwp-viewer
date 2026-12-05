import '../shared/protocol';
import type {
  FontCatalogResponse,
  FontChunkResponse,
  FontFaceRecord,
  FontFamilySummary,
  FontSourceKind
} from '../shared/protocol';
import { repairTrueTypeFont } from './ttf-repair';

const CHUNK_SIZE = 650 * 1024;
const MAX_RATE_LIMIT_RETRIES = 6;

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

function needsIpcStreaming(source: FontSourceKind): boolean {
  return source === 'hancom' || source === 'custom';
}

function normalizeKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '');
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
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
  private catalog: FontCatalogResponse = { families: [], scannedDirs: [], totalFaces: 0 };
  private aliasIndex = new Map<string, FontFamilySummary>();
  private faceCache = new Map<string, Promise<boolean>>();
  private loadedFaceIds = new Set<string>();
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
      this.rebuildIndex();
    } catch {
      // Keep empty catalog if worker is unavailable
    }
    return this.catalog;
  }

  findFamily(name: string): FontFamilySummary | null {
    if (!name) return null;
    const key = normalizeKey(name);
    const direct = this.aliasIndex.get(key);
    if (direct) return direct;

    for (const [a, b] of CROSS_ALIAS_PAIRS) {
      if (key === a) {
        const hit = this.aliasIndex.get(b);
        if (hit) return hit;
      } else if (key === b) {
        const hit = this.aliasIndex.get(a);
        if (hit) return hit;
      }
    }
    return null;
  }

  async ensureFamilyLoaded(
    familyName: string,
    options?: { primaryOnly?: boolean; extraAlias?: string }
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

    const targets = options?.primaryOnly ? [family.faces[0]] : family.faces;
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
        primaryOnly: true,
        extraAlias: item.requestedName
      });
      if (ok) loadedCount += 1;
    }

    onProgress?.(loadedCount, matched.length, true);
    return loadedCount;
  }

  dispose(): void {
    this.disposed = true;
  }

  private rebuildIndex(): void {
    this.aliasIndex.clear();
    for (const fam of this.catalog.families) {
      this.aliasIndex.set(normalizeKey(fam.name), fam);
      for (const alias of fam.aliases) {
        const key = normalizeKey(alias);
        if (!this.aliasIndex.has(key)) {
          this.aliasIndex.set(key, fam);
        }
      }
    }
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

    const run = this.enqueue(async () => {
      if (this.disposed || typeof FontFace === 'undefined' || typeof document === 'undefined') {
        return false;
      }
      const bytes = await this.downloadFaceBytes(face);
      if (!bytes || this.disposed) {
        return false;
      }
      const registered = await this.registerFontAliases(bytes, face, aliases);
      if (registered) {
        this.loadedFaceIds.add(face.id);
      }
      return registered;
    });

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
    repairTrueTypeFont(bytes);
    const ab =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;

    for (const alias of aliases) {
      if (!alias) continue;
      try {
        const ff = new FontFace(alias, ab, descriptor);
        await ff.load();
        document.fonts.add(ff);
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
