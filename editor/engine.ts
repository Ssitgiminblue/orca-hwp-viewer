import init, { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { ContentLossReport, DocumentInfo, PageInfo, SourceFormat, TableDimensions } from './types';
import { defaultPageInfo, toExactArrayBuffer } from './utils';

let engineInitPromise: Promise<void> | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;
let lastMeasureFont = '';
let lastResolvedFont = '';

export interface CanvasMetricRequest {
  key: string;
  cluster: string;
  font: string;
}

interface CanvasMetricRequestPayload {
  revision?: number;
  requests?: CanvasMetricRequest[];
}

interface CanvasMetricReply {
  key: string;
  cluster: string;
  font: string;
  resolvedFont: string;
  measuredAdvancePx: number;
}

export function resetMeasureFontCache(): void {
  lastMeasureFont = '';
  lastResolvedFont = '';
}

function measureWithCanvas(font: string, cluster: string): { width: number; resolvedFont: string } | null {
  if (typeof document === 'undefined') {
    return null;
  }
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  if (!measureCtx) {
    return null;
  }
  if (font !== lastMeasureFont) {
    measureCtx.font = font;
    lastMeasureFont = font;
    lastResolvedFont = measureCtx.font || font;
  }
  const resolvedFont = lastResolvedFont || measureCtx.font || font;
  return {
    width: measureCtx.measureText(cluster).width,
    resolvedFont
  };
}

/**
 * Temporarily switches a document back to portable metrics for SVG/HTML export
 * and restores Canvas2D supplemental metrics afterwards if they were active.
 */
export function withPortableMetrics<T>(doc: HwpDocument, fn: () => T): T {
  const wasCanvasActive = Boolean(doc.canvasMetricsActive());
  if (wasCanvasActive) {
    try {
      doc.selectCanvasMetrics(false);
    } catch {
      // Ignore metric mode toggle failure
    }
  }
  try {
    return fn();
  } finally {
    if (wasCanvasActive) {
      try {
        doc.selectCanvasMetrics(true);
      } catch {
        // Ignore metric mode restore failure
      }
    }
  }
}

/**
 * Collects unmeasured Canvas2D glyph/cluster requests from rhwp, measures them,
 * registers replies for the current document/font generation, and enables Canvas metrics.
 */
export function syncCanvasMetrics(
  doc: HwpDocument,
  docGeneration: number,
  fontGeneration: number,
  measureFn?: (font: string, cluster: string) => number
): boolean {
  try {
    const raw = doc.collectCanvasMetricRequests(docGeneration, fontGeneration);
    const parsed = parseJsonSafe<CanvasMetricRequestPayload | null>(raw, null);
    const revision = parsed?.revision;
    if (typeof revision !== 'number' || !Number.isFinite(revision)) {
      return false;
    }

    const requests = Array.isArray(parsed?.requests) ? parsed.requests : [];
    const replies: CanvasMetricReply[] = [];

    for (const req of requests) {
      if (!req || typeof req.key !== 'string' || typeof req.cluster !== 'string' || typeof req.font !== 'string') {
        continue;
      }
      let width: number;
      let resolvedFont: string;
      if (measureFn) {
        width = measureFn(req.font, req.cluster);
        resolvedFont = req.font;
      } else {
        const measured = measureWithCanvas(req.font, req.cluster);
        if (measured === null) {
          return false;
        }
        width = measured.width;
        resolvedFont = measured.resolvedFont;
      }
      if (!Number.isFinite(width) || width <= 0) {
        continue;
      }
      replies.push({
        key: req.key,
        cluster: req.cluster,
        font: req.font,
        resolvedFont,
        measuredAdvancePx: width
      });
    }

    doc.registerCanvasMetricReplies(docGeneration, fontGeneration, revision, JSON.stringify(replies));
    doc.selectCanvasMetrics(true);
    return Boolean(doc.canvasMetricsActive());
  } catch {
    return false;
  }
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
  const stream = new Blob([toExactArrayBuffer(compressed)])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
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

/** Read page geometry, using standard paper dimensions if rhwp returns no data. */
export function readPageInfo(doc: HwpDocument, pageIndex: number): PageInfo {
  return parseJsonSafe<PageInfo | null>(doc.getPageInfo(pageIndex), null) ?? defaultPageInfo(pageIndex);
}

/** Count the inline controls reported for a paragraph. */
export function getControlCount(doc: HwpDocument, section: number, para: number): number {
  const positions = parseJsonSafe<unknown>(doc.getControlTextPositions(section, para), null);
  return Array.isArray(positions) ? positions.length : 0;
}

/** Read table geometry when the paragraph control can be inspected as a table. */
export function readTableDimensions(
  doc: HwpDocument, section: number, para: number, controlIndex: number
): TableDimensions | null {
  try {
    return parseJsonSafe<TableDimensions | null>(doc.getTableDimensions(section, para, controlIndex), null);
  } catch {
    return null;
  }
}
