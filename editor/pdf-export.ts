import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { readPageInfo } from './engine';
import { decodeBase64ToBytes } from './utils';

export interface PdfPageImage {
  widthPt: number;
  heightPt: number;
  pixelWidth: number;
  pixelHeight: number;
  jpegBytes: Uint8Array;
}

export interface PdfExportOptions {
  scale?: number;
  jpegQuality?: number;
  signal?: AbortSignal;
  onProgress?: (page: number, total: number) => void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  if (typeof DOMException !== 'undefined') {
    throw new DOMException('PDF 내보내기가 취소되었습니다.', 'AbortError');
  }
  const err = new Error('PDF 내보내기가 취소되었습니다.');
  err.name = 'AbortError';
  throw err;
}

const PDF_BINARY_HEADER = new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Uint8Array> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality)
    );
    if (blob) {
      return new Uint8Array(await blob.arrayBuffer());
    }
  }

  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const comma = dataUrl.indexOf(',');
  if (comma === -1) {
    throw new Error('캔버스를 JPEG로 인코딩하지 못했습니다.');
  }
  return decodeBase64ToBytes(dataUrl.slice(comma + 1));
}

/**
 * Builds a minimal PDF 1.4 document embedding each rendered page as a DeviceRGB
 * DCTDecode (JPEG) Image XObject with exact byte-offset xref table.
 */
export function buildPdfFromJpegPages(pages: readonly PdfPageImage[]): Uint8Array {
  if (pages.length === 0) {
    throw new Error('PDF로 내보낼 페이지가 없습니다.');
  }

  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  const push = (chunk: Uint8Array): void => {
    chunks.push(chunk);
    totalLength += chunk.byteLength;
  };

  const totalObjects = 2 + pages.length * 3;
  const offsets = new Array<number>(totalObjects + 1).fill(0);

  push(asciiBytes('%PDF-1.4\n'));
  push(PDF_BINARY_HEADER);

  // 1: Catalog
  offsets[1] = totalLength;
  push(asciiBytes('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));

  // 2: Pages
  const kids = pages.map((_, idx) => `${3 + idx * 3} 0 R`).join(' ');
  offsets[2] = totalLength;
  push(asciiBytes(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`));

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (
      page.widthPt <= 0 ||
      page.heightPt <= 0 ||
      page.pixelWidth <= 0 ||
      page.pixelHeight <= 0 ||
      page.jpegBytes.byteLength === 0
    ) {
      throw new Error(`페이지 ${i + 1}의 PDF 이미지 메타데이터가 올바르지 않습니다.`);
    }

    const pageObj = 3 + i * 3;
    const contentObj = 4 + i * 3;
    const imgObj = 5 + i * 3;

    const w = page.widthPt.toFixed(2);
    const h = page.heightPt.toFixed(2);

    offsets[pageObj] = totalLength;
    push(
      asciiBytes(
        `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`
      )
    );

    const streamBody = `q\n${w} 0 0 ${h} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets[contentObj] = totalLength;
    push(
      asciiBytes(
        `${contentObj} 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}endstream\nendobj\n`
      )
    );

    offsets[imgObj] = totalLength;
    push(
      asciiBytes(
        `${imgObj} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${Math.round(page.pixelWidth)} /Height ${Math.round(page.pixelHeight)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpegBytes.byteLength} >>\nstream\n`
      )
    );
    push(page.jpegBytes);
    push(asciiBytes('\nendstream\nendobj\n'));
  }

  const xrefOffset = totalLength;
  const xrefLines = [`xref\n0 ${totalObjects + 1}\n`, '0000000000 65535 f \n'];
  for (let obj = 1; obj <= totalObjects; obj++) {
    xrefLines.push(`${String(offsets[obj]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );
  push(asciiBytes(xrefLines.join('')));

  const result = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of chunks) {
    result.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return result;
}

export async function exportDocumentToPdfBytes(
  doc: HwpDocument,
  options?: PdfExportOptions
): Promise<Uint8Array> {
  const signal = options?.signal;
  throwIfAborted(signal);

  if (typeof document === 'undefined') {
    throw new Error('PDF 내보내기는 브라우저 환경에서만 사용할 수 있습니다.');
  }

  const pageCount = Math.max(0, doc.pageCount());
  if (pageCount === 0) {
    throw new Error('PDF로 내보낼 페이지가 없습니다.');
  }

  const scale = options?.scale ?? (pageCount > 80 ? 1.5 : 2.0);
  const jpegQuality = options?.jpegQuality ?? 0.92;

  const renderCanvas = document.createElement('canvas');
  const flatCanvas = document.createElement('canvas');
  const flatCtx = flatCanvas.getContext('2d');
  if (!flatCtx) {
    throw new Error('2D 캔버스 컨텍스트를 생성하지 못했습니다.');
  }

  const pageImages: PdfPageImage[] = [];

  try {
    for (let i = 0; i < pageCount; i++) {
      throwIfAborted(signal);
      const info = readPageInfo(doc, i);

      const widthPt = (Math.max(100, info.width) * 72) / 96;
      const heightPt = (Math.max(100, info.height) * 72) / 96;

      doc.renderPageToCanvas(i, renderCanvas, scale);
      const pxW = Math.max(1, renderCanvas.width);
      const pxH = Math.max(1, renderCanvas.height);

      flatCanvas.width = pxW;
      flatCanvas.height = pxH;
      // Composite onto opaque white because JPEG has no alpha channel
      flatCtx.fillStyle = '#ffffff';
      flatCtx.fillRect(0, 0, pxW, pxH);
      flatCtx.drawImage(renderCanvas, 0, 0);

      const jpegBytes = await canvasToJpegBytes(flatCanvas, jpegQuality);
      throwIfAborted(signal);
      pageImages.push({
        widthPt,
        heightPt,
        pixelWidth: pxW,
        pixelHeight: pxH,
        jpegBytes
      });
      options?.onProgress?.(i + 1, pageCount);
    }
  } finally {
    renderCanvas.width = 0;
    renderCanvas.height = 0;
    flatCanvas.width = 0;
    flatCanvas.height = 0;
  }

  throwIfAborted(signal);
  return buildPdfFromJpegPages(pageImages);
}
