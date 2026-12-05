import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { exportDocumentBytes, parseJsonSafe } from './engine';
import {
  exportPageSvg,
  exportToMarkdown,
  exportToPlainText,
  exportToStandaloneHtml
} from './exporter';
import { exportDocumentToPdfBytes } from './pdf-export';
import type { PageViewport } from './renderer';
import { byId, sanitizeExportFileName, toExactArrayBuffer } from './utils';

const DEFAULT_EXPORT_BASE = '한글 문서';

export function deriveDocumentBaseName(
  doc: HwpDocument | null,
  hostFileName?: string | null
): string {
  if (hostFileName) {
    const fromHost = sanitizeExportFileName(hostFileName, '');
    if (fromHost) {
      return fromHost;
    }
  }

  if (doc) {
    try {
      const nav = parseJsonSafe<{ outline?: Array<{ title?: string }> }>(
        doc.getOutlineNavigation(),
        {}
      );
      if (Array.isArray(nav.outline)) {
        for (const item of nav.outline) {
          const title = typeof item?.title === 'string' ? item.title : '';
          const candidate = sanitizeExportFileName(title, '', false);
          if (candidate) {
            return candidate;
          }
        }
      }
    } catch {
      // Fall back to body text inspection
    }

    try {
      if (doc.getSectionCount() > 0) {
        const paraCount = Math.min(doc.getParagraphCount(0), 20);
        for (let p = 0; p < paraCount; p++) {
          const len = doc.getParagraphLength(0, p);
          if (len <= 0) continue;
          const snippet = doc.getTextRange(0, p, 0, Math.min(len, 120));
          for (const line of snippet.split(/[\r\n]+/)) {
            const candidate = sanitizeExportFileName(line, '', false);
            if (candidate) {
              return candidate;
            }
          }
        }
      }
    } catch {
      // Fall back to page text inspection
    }

    try {
      if (doc.pageCount() > 0) {
        const parsedPageText = parseJsonSafe<unknown>(doc.getPageText(0), '');
        const pageText = typeof parsedPageText === 'string' ? parsedPageText : '';
        for (const line of pageText.split(/[\r\n]+/)) {
          const candidate = sanitizeExportFileName(line, '', false);
          if (candidate) {
            return candidate;
          }
        }
      }
    } catch {
      // Ignore fallback errors
    }
  }

  return DEFAULT_EXPORT_BASE;
}

export interface ExportMenuOptions {
  viewport: PageViewport;
  getDocument: () => HwpDocument | null;
  getBaseName: () => string;
  getStatusText: () => string;
  setStatusText: (text: string) => void;
  showError: (message: string) => void;
}

export class ExportMenuController {
  private readonly menuExportEl = byId<HTMLElement>('menu-export');
  private readonly bannerPdfReadyEl = byId<HTMLElement>('banner-pdf-ready');
  private readonly labelPdfReadyEl = byId<HTMLElement>('label-pdf-ready');

  private readonly options: ExportMenuOptions;
  private readonly ac = new AbortController();

  private isExportingPdf = false;
  private pendingPdfBuffer: ArrayBuffer | null = null;
  private pendingPdfName = `${DEFAULT_EXPORT_BASE}.pdf`;

  constructor(options: ExportMenuOptions) {
    this.options = options;
    this.bindEvents();
  }

  clearPendingPdf(): void {
    this.pendingPdfBuffer = null;
    this.pendingPdfName = `${DEFAULT_EXPORT_BASE}.pdf`;
    this.bannerPdfReadyEl.classList.remove('is-visible');
  }

  dispose(): void {
    this.ac.abort();
    this.clearPendingPdf();
  }

  private bindEvents(): void {
    const { signal } = this.ac;

    // Called directly inside click gesture so orca.files.saveAs has transient user activation
    this.menuExportEl.addEventListener(
      'click',
      async (e) => {
        const btn = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-export]');
        const doc = this.options.getDocument();
        if (!btn || !doc || !orca.files) return;
        const kind = btn.dataset.export;
        this.menuExportEl.classList.remove('is-open');
        await this.runExport(doc, kind);
      },
      { signal }
    );

    byId('btn-save-pending-pdf').addEventListener(
      'click',
      async () => {
        const ab = this.pendingPdfBuffer;
        if (!ab || !orca.files) return;
        const res = await orca.files.saveAs({
          suggestedName: this.pendingPdfName,
          mimeType: 'application/pdf',
          data: ab
        });
        if (res.status === 'saved') {
          this.clearPendingPdf();
          this.options.setStatusText('PDF 저장됨');
        }
      },
      { signal }
    );

    byId('btn-dismiss-pending-pdf').addEventListener('click', () => this.clearPendingPdf(), {
      signal
    });
  }

  private async runExport(doc: HwpDocument, kind: string | undefined): Promise<void> {
    const base = this.options.getBaseName() || DEFAULT_EXPORT_BASE;
    if (kind === 'pdf') {
      await this.exportPdf(doc, base);
    } else if (kind === 'md') {
      await orca.files.saveAs({
        suggestedName: `${base}.md`,
        mimeType: 'text/markdown',
        data: exportToMarkdown(doc)
      });
    } else if (kind === 'txt') {
      await orca.files.saveAs({
        suggestedName: `${base}.txt`,
        mimeType: 'text/plain',
        data: exportToPlainText(doc)
      });
    } else if (kind === 'html') {
      await orca.files.saveAs({
        suggestedName: `${base}.html`,
        mimeType: 'text/html',
        data: exportToStandaloneHtml(doc, base)
      });
    } else if (kind === 'svg') {
      const page = this.options.viewport.getCurrentPage();
      await orca.files.saveAs({
        suggestedName: `${base}-page-${page + 1}.svg`,
        mimeType: 'image/svg+xml',
        data: exportPageSvg(doc, page)
      });
    } else if (kind === 'hwpx') {
      const { bytes } = exportDocumentBytes(doc, 'hwpx');
      await orca.files.saveAs({
        suggestedName: `${base}.hwpx`,
        mimeType: 'application/hwpx+zip',
        data: toExactArrayBuffer(bytes)
      });
    }
  }

  private async exportPdf(doc: HwpDocument, base: string): Promise<void> {
    if (this.isExportingPdf) return;
    this.clearPendingPdf();
    this.isExportingPdf = true;
    const prevStatus = this.options.getStatusText() || '저장됨';
    try {
      const pdfBytes = await exportDocumentToPdfBytes(doc, {
        onProgress: (page, total) => {
          this.options.setStatusText(`PDF 생성 중 (${page}/${total})...`);
        }
      });
      const ab = toExactArrayBuffer(pdfBytes);
      try {
        const res = await orca.files.saveAs({
          suggestedName: `${base}.pdf`,
          mimeType: 'application/pdf',
          data: ab
        });
        this.options.setStatusText(res.status === 'saved' ? 'PDF 저장됨' : prevStatus);
      } catch {
        this.pendingPdfBuffer = ab;
        this.pendingPdfName = `${base}.pdf`;
        const mb = (ab.byteLength / (1024 * 1024)).toFixed(1);
        this.labelPdfReadyEl.textContent = `PDF(${mb} MB)가 준비되었습니다. 저장 버튼을 눌러 주세요.`;
        this.bannerPdfReadyEl.classList.add('is-visible');
        this.options.setStatusText('PDF 저장 대기 중');
      }
    } catch (error) {
      this.options.setStatusText(prevStatus);
      this.options.showError(
        error instanceof Error ? `PDF 생성 실패: ${error.message}` : String(error)
      );
    } finally {
      this.isExportingPdf = false;
    }
  }
}
