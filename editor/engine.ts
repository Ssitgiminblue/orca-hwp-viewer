import init, { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { ContentLossReport, DocumentInfo, SourceFormat } from './types';

const SERIF_FALLBACK = `'AppleMyungjo', 'NanumMyeongjo', 'Noto Serif KR', 'Batang', serif`;
const SANS_FALLBACK = `'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans KR', 'NanumGothic', sans-serif`;

const FONT_FAMILY_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/함초롬바탕|한컴바탕|HY명조|HY신명조|HY견명조|한양신명조|휴먼명조|신명조|바탕|궁서|Haansoft Batang/i, SERIF_FALLBACK],
  [/함초롬돋움|한컴돋움|HY고딕|돋움|굴림|맑은\s*고딕|Haansoft Dotum/i, SANS_FALLBACK]
];

let engineInitPromise: Promise<void> | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;
let lastMeasureFont = '';

function mapFontStack(fontSpec: string): string {
  for (const [pattern, stack] of FONT_FAMILY_ALIASES) {
    if (pattern.test(fontSpec)) {
      return `${fontSpec}, ${stack}`;
    }
  }
  return fontSpec;
}

export function resetMeasureFontCache(): void {
  lastMeasureFont = '';
}

export function installMeasureTextShim(): void {
  const g = globalThis as typeof globalThis & {
    measureTextWidth?: (font: string, text: string) => number;
  };
  if (typeof g.measureTextWidth === 'function') {
    return;
  }

  if (typeof document !== 'undefined') {
    g.measureTextWidth = (font: string, text: string): number => {
      if (!measureCtx) {
        measureCtx = document.createElement('canvas').getContext('2d');
      }
      if (!measureCtx) {
        return approximateWidth(font, text);
      }
      const normalized = mapFontStack(font);
      if (normalized !== lastMeasureFont) {
        measureCtx.font = normalized;
        lastMeasureFont = normalized;
      }
      return measureCtx.measureText(text).width;
    };
    return;
  }

  g.measureTextWidth = approximateWidth;
}

function approximateWidth(font: string, text: string): number {
  const match = /([0-9.]+)\s*(px|pt)?/.exec(font);
  const size = match ? parseFloat(match[1]) : 12;
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xff00 && cp <= 0xffef);
    width += isWide ? size : size * 0.55;
  }
  return width;
}

interface WasmManifest {
  version: string;
  encoding?: 'raw' | 'gzip';
  rawBytes?: number;
  compressedBytes?: number;
  totalBytes?: number;
  parts: string[];
}

async function decompressGzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('이 환경에서는 gzip WASM 해제를 지원하지 않습니다.');
  }
  const ab =
    compressed.buffer instanceof ArrayBuffer &&
    compressed.byteOffset === 0 &&
    compressed.byteLength === compressed.buffer.byteLength
      ? compressed.buffer
      : compressed.slice().buffer;
  const stream = new Blob([ab]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function fetchSplitWasmBytes(): Promise<Uint8Array> {
  const manifestUrl = new URL('./vendor/rhwp/wasm-manifest.json', import.meta.url);
  const manifestRes = await fetch(manifestUrl);
  if (!manifestRes.ok) {
    throw new Error(`WASM 매니페스트 로드 실패: HTTP ${manifestRes.status}`);
  }
  const manifest = (await manifestRes.json()) as WasmManifest;
  if (!Array.isArray(manifest.parts) || manifest.parts.length === 0) {
    throw new Error('WASM 매니페스트에 파트 목록이 없습니다.');
  }

  const buffers = await Promise.all(
    manifest.parts.map(async (partName) => {
      const partUrl = new URL(`./vendor/rhwp/${partName}`, import.meta.url);
      const res = await fetch(partUrl);
      if (!res.ok) {
        throw new Error(`WASM 파트(${partName}) 로드 실패: HTTP ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    })
  );

  let combined: Uint8Array;
  if (buffers.length === 1) {
    combined = buffers[0];
  } else {
    const actualTotal = buffers.reduce((sum, buf) => sum + buf.byteLength, 0);
    combined = new Uint8Array(actualTotal);
    let offset = 0;
    for (const buf of buffers) {
      combined.set(buf, offset);
      offset += buf.byteLength;
    }
  }

  if (manifest.encoding === 'gzip') {
    return await decompressGzipBytes(combined);
  }
  return combined;
}

export async function initRhwpEngine(wasmOverride?: BufferSource): Promise<void> {
  if (!engineInitPromise) {
    engineInitPromise = (async () => {
      installMeasureTextShim();
      if (wasmOverride) {
        await init({ module_or_path: wasmOverride });
      } else {
        const wasmBytes = await fetchSplitWasmBytes();
        await init({ module_or_path: wasmBytes });
      }
    })().catch((error) => {
      engineInitPromise = null;
      throw error;
    });
  }
  return engineInitPromise;
}

export function normalizeSourceFormat(raw?: string): SourceFormat {
  const lower = (raw ?? '').trim().toLowerCase().replace(/^\./, '');
  if (lower === 'hwp') {
    return 'hwp';
  }
  if (lower === 'hml') {
    return 'hml';
  }
  return 'hwpx';
}

export function detectFormatFromBytes(bytes: Uint8Array, hint?: string): SourceFormat {
  if (bytes.byteLength >= 4) {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      return 'hwpx';
    }
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
      return 'hwp';
    }
    // Check HWP 3.x header "HWP Document File"
    if (bytes[0] === 0x48 && bytes[1] === 0x57 && bytes[2] === 0x50) {
      return 'hwp';
    }
  }
  if (bytes.byteLength > 0) {
    for (let i = 0; i < Math.min(bytes.byteLength, 32); i++) {
      const b = bytes[i];
      if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
        continue;
      }
      if (b === 0x3c) {
        return 'hml';
      }
      break;
    }
  }
  return normalizeSourceFormat(hint);
}

export interface OpenedHwpDocument {
  doc: HwpDocument;
  sourceFormat: SourceFormat;
  isNewBlank: boolean;
}

export function openHwpBytes(
  bytes: Uint8Array,
  fileTypeHint?: string,
  password?: string
): OpenedHwpDocument {
  if (bytes.byteLength === 0) {
    const doc = HwpDocument.createEmpty();
    doc.createBlankDocument();
    return {
      doc,
      sourceFormat: normalizeSourceFormat(fileTypeHint || 'hwpx'),
      isNewBlank: true
    };
  }

  const doc =
    password !== undefined
      ? HwpDocument.openWithPassword(bytes, password)
      : new HwpDocument(bytes);

  let detected: SourceFormat;
  try {
    detected = normalizeSourceFormat(doc.getSourceFormat());
  } catch {
    detected = detectFormatFromBytes(bytes, fileTypeHint);
  }

  return {
    doc,
    sourceFormat: detected,
    isNewBlank: false
  };
}

export function exportDocumentBytes(
  doc: HwpDocument,
  format: SourceFormat
): { bytes: Uint8Array; lossReport: ContentLossReport | null } {
  const exp = format === 'hwp' ? doc.exportHwpWithReport() : doc.exportHwpxWithReport();
  try {
    let lossReport: ContentLossReport | null = null;
    try {
      const rawLoss = exp.contentLoss();
      if (rawLoss) {
        lossReport = JSON.parse(rawLoss) as ContentLossReport;
      }
    } catch {
      lossReport = null;
    }
    const bytes = exp.takeBytes();
    return { bytes, lossReport };
  } finally {
    exp.free();
  }
}

export function isPasswordRequiredError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return /비밀번호|암호|password|encrypt|decrypt/i.test(message);
}

export function isDistributionDocument(info: DocumentInfo | null): boolean {
  if (!info) {
    return false;
  }
  return Boolean(info.isDistribution || info.distribution || info.viewOnly);
}

export function safeFreeDocument(doc: HwpDocument | null | undefined): void {
  if (!doc) {
    return;
  }
  try {
    doc.free();
  } catch {
    // Ignore double-free on shutdown or reload
  }
}

export function parseJsonSafe<T>(raw: string, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
