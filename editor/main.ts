import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { startDocumentBridge, type DocumentBridge } from './document-bridge';
import { EditorController } from './editor-controller';
import {
  exportDocumentBytes,
  initRhwpEngine,
  isDistributionDocument,
  isPasswordRequiredError,
  openHwpBytes,
  parseJsonSafe,
  resetMeasureFontCache,
  safeFreeDocument,
  syncCanvasMetrics
} from './engine';
import { deriveDocumentBaseName, ExportMenuController } from './export-menu';
import { HostFontLoader } from './font-loader';
import { OutlineSidebar } from './outline';
import { PageViewport } from './renderer';
import { SearchBarController } from './search-bar';
import { ToolbarController } from './toolbar';
import type { DocumentInfo, SourceFormat } from './types';
import { byId, detectInitialColorScheme } from './utils';

const scrollEl = byId<HTMLElement>('scroll-viewport');
const pagesEl = byId<HTMLElement>('pages-container');
const imeEl = byId<HTMLTextAreaElement>('ime-input');
const sidebarEl = byId<HTMLElement>('sidebar');
const loadingEl = byId<HTMLElement>('loading-overlay');
const loadingLabelEl = byId<HTMLElement>('label-loading');

const bannerDistEl = byId<HTMLElement>('banner-distribution');
const bannerLossEl = byId<HTMLElement>('banner-loss');
const labelLossTextEl = byId<HTMLElement>('label-loss-text');

const modalPasswordEl = byId<HTMLElement>('modal-password');
const formPasswordEl = byId<HTMLFormElement>('form-password');
const inputPasswordEl = byId<HTMLInputElement>('input-password');
const labelPasswordErrorEl = byId<HTMLElement>('label-password-error');
const modalErrorEl = byId<HTMLElement>('modal-error');
const labelErrorDetailEl = byId<HTMLElement>('label-error-detail');

const statusDocEl = byId<HTMLElement>('status-doc');
const statusSaveEl = byId<HTMLElement>('status-save');

class HwpEditorApp {
  private readonly events = new AbortController();
  private readonly unsubscribers: Array<() => void> = [];

  private trackSubscription(subscription: { dispose(): void } | (() => void)): void {
    this.unsubscribers.push(
      typeof subscription === 'function' ? subscription : () => subscription.dispose()
    );
  }

  private bridge: DocumentBridge | null = null;
  private currentDoc: HwpDocument | null = null;
  private currentFormat: SourceFormat = 'hwpx';
  private latestFormat: SourceFormat = 'hwpx';
  private loadGeneration = 0;
  private latestBytes: Uint8Array = new Uint8Array(0);
  private isReadOnlyMode = false;
  private isDistribution = false;
  private manualViewOnly = false;
  private darkPaperOverride: boolean | null = null;
  private currentColorScheme: 'light' | 'dark' = 'dark';
  private encodeTimer: ReturnType<typeof setTimeout> | null = null;
  private hasPendingExport = false;
  private lastCommitError: string | null = null;
  private fontLoadGeneration = 0;
  private docMetricGeneration = 0;
  private fontMetricGeneration = 0;
  private currentSectionCount = 1;
  private docFontsUsed: string[] = [];

  private readonly fontLoader = new HostFontLoader();

  private canEditDocument(): boolean {
    return Boolean(this.currentDoc && !this.isReadOnlyMode && !this.isDistribution && !this.manualViewOnly);
  }

  setLoading(open: boolean, text?: string): void {
    if (text) loadingLabelEl.textContent = text;
    loadingEl.classList.toggle('is-open', open);
  }

  showErrorModal(message: string): void {
    labelErrorDetailEl.textContent = message;
    modalErrorEl.classList.add('is-open');
  }

  private markDocumentDirty(): void {
    this.hasPendingExport = true;
    this.scheduleCommit();
  }

  private updateDocumentPageCountUi(pageCount: number): void {
    this.toolbar.setDocumentHeader(this.currentFormat, pageCount);
    statusDocEl.textContent = `${this.currentFormat.toUpperCase()} · ${this.currentSectionCount}구역 · ${pageCount}페이지`;
    if (this.currentDoc) {
      this.sidebar.setDocument(this.currentDoc);
    }
  }

  private readonly viewport: PageViewport = new PageViewport(scrollEl, pagesEl, {
    onPageChange: (pageIndex) => {
      this.toolbar.setCurrentPage(pageIndex);
      this.sidebar.setCurrentPage(pageIndex);
    },
    onPageCountChange: (pageCount) => {
      this.updateDocumentPageCountUi(pageCount);
    },
    onZoomChange: (_scale, mode) => {
      this.toolbar.setZoomValue(mode);
    },
    onExternalLinkClick: (url) => {
      void orca.shell?.openExternal(url);
    }
  });

  private readonly sidebar: OutlineSidebar = new OutlineSidebar(sidebarEl, (pageIndex, section, paragraph) => {
    this.viewport.scrollToPage(pageIndex);
    if (typeof section === 'number' && typeof paragraph === 'number') {
      this.editor.jumpToParagraph(section, paragraph);
    }
  });

  private readonly editor: EditorController = new EditorController(pagesEl, this.viewport, imeEl, {
    onMutated: () => {
      statusSaveEl.textContent = '편집 중...';
      this.searchBar.onDocumentChanged();
      this.markDocumentDirty();
    },
    onToolbarStateChange: (state) => this.toolbar.syncState(state),
    onDistributionBlocked: () => {
      this.isDistribution = true;
      bannerDistEl.classList.add('is-visible');
      this.editor.setEditingEnabled(false);
      this.updateEditingBannerState();
    },
    onOpenFind: (withReplace) => this.searchBar.open(withReplace),
    onRequestFlush: () => {
      void this.flushPendingExport().catch(() => {});
    }
  });

  private readonly searchBar = new SearchBarController({
    viewport: this.viewport,
    getDocument: () => this.currentDoc,
    canEdit: () => this.canEditDocument(),
    runDocumentMutation: (mutate) => this.editor.runExternalMutation(mutate),
    onDocumentMutated: () => this.markDocumentDirty()
  });

  private readonly exportMenu = new ExportMenuController({
    viewport: this.viewport,
    getDocument: () => this.currentDoc,
    getBaseName: () => deriveDocumentBaseName(this.currentDoc, this.bridge?.fileName),
    getStatusText: () => statusSaveEl.textContent ?? '',
    setStatusText: (text) => {
      statusSaveEl.textContent = text;
    },
    showError: (message) => this.showErrorModal(message)
  });

  private readonly toolbar: ToolbarController = new ToolbarController({
    scrollEl,
    viewport: this.viewport,
    sidebar: this.sidebar,
    editor: this.editor,
    fontLoader: this.fontLoader,
    getDocument: () => this.currentDoc,
    getStatusText: () => statusSaveEl.textContent ?? '',
    setStatusText: (text) => {
      statusSaveEl.textContent = text;
    },
    onToggleViewOnly: () => {
      this.manualViewOnly = !this.manualViewOnly;
      this.updateEditingBannerState();
    },
    onToggleDarkPaper: () => {
      const next = !(this.darkPaperOverride ?? pagesEl.classList.contains('hwp-dark-paper'));
      this.darkPaperOverride = next;
      this.viewport.setDarkPaper(next);
      this.toolbar.setDarkPaperActive(next);
    },
    onFontsChanged: () => {
      void this.refreshDocumentFontMetrics();
    }
  });

  private updateEditingBannerState(): void {
    const canEdit = this.canEditDocument();
    this.editor.setEditingEnabled(canEdit);
    this.toolbar.setEditingMode(canEdit, this.isReadOnlyMode || this.isDistribution);
    bannerDistEl.classList.toggle('is-visible', this.isDistribution);
  }

  private isCurrentFontLoad(doc: HwpDocument, gen: number, docGen: number): boolean {
    return (
      !this.events.signal.aborted &&
      this.currentDoc === doc &&
      gen === this.fontLoadGeneration &&
      docGen === this.docMetricGeneration
    );
  }

  private resyncFontMetrics(doc: HwpDocument, reflow: boolean): void {
    resetMeasureFontCache();
    syncCanvasMetrics(doc, this.docMetricGeneration, ++this.fontMetricGeneration);
    if (reflow) {
      try {
        doc.reflowLinesegs();
      } catch {
        // Some documents do not support line reflow.
      }
    }
    this.viewport.syncDocumentPages(doc, 0);
  }

  private async refreshDocumentFontMetrics(): Promise<void> {
    const gen = this.fontLoadGeneration;
    const docGen = this.docMetricGeneration;
    const doc = this.currentDoc;
    if (!doc) return;
    await this.fontLoader.loadNativeOtfFontsForDocument(doc, {
      isCurrent: () => this.isCurrentFontLoad(doc, gen, docGen)
    });
    if (this.isCurrentFontLoad(doc, gen, docGen)) this.resyncFontMetrics(doc, false);
  }

  private async startDocumentFontLoading(fontsUsed: readonly string[]): Promise<void> {
    const gen = ++this.fontLoadGeneration;
    const docGen = this.docMetricGeneration;
    const doc = this.currentDoc;
    if (!doc) return;

    const cssLoaded = fontsUsed.length > 0 ? await this.fontLoader.loadDocumentFonts(fontsUsed) : 0;
    if (!this.isCurrentFontLoad(doc, gen, docGen)) return;
    const otfLoaded = await this.fontLoader.loadNativeOtfFontsForDocument(doc, {
      isCurrent: () => this.isCurrentFontLoad(doc, gen, docGen)
    });
    if (!this.isCurrentFontLoad(doc, gen, docGen) || (cssLoaded === 0 && otfLoaded === 0)) return;

    this.resyncFontMetrics(doc, true);
    if (cssLoaded > 0 && otfLoaded > 0) {
      statusSaveEl.textContent = `글꼴 ${cssLoaded}종 · 메트릭 ${otfLoaded}종 적용됨`;
    } else if (cssLoaded > 0) {
      statusSaveEl.textContent = `한컴 글꼴 ${cssLoaded}종 적용됨`;
    } else {
      statusSaveEl.textContent = `글꼴 메트릭 ${otfLoaded}종 적용됨`;
    }
  }

  private async applySettingsFromHost(): Promise<void> {
    try {
      const zoom = await orca.settings.get('defaultZoom');
      if (this.events.signal.aborted) return;
      if (zoom === 'fit-width' || zoom === 'fit-page') {
        this.viewport.setZoom(zoom);
      } else if (typeof zoom === 'string') {
        const numeric = Number(zoom) / 100;
        if (Number.isFinite(numeric) && numeric >= 0.4) {
          this.viewport.setZoom(numeric);
        }
      }
    } catch {
      // Ignore when settings:own is unavailable in fallback test
    }

    try {
      const darkPaper = await orca.settings.get('darkPaperInDarkMode');
      if (this.events.signal.aborted) return;
      if (this.darkPaperOverride === null) {
        const enabled = Boolean(darkPaper) && this.currentColorScheme === 'dark';
        this.viewport.setDarkPaper(enabled);
        this.toolbar.setDarkPaperActive(enabled);
      }
    } catch {
      // Ignore default fallback
    }
  }

  private scheduleCommit(): void {
    if (this.encodeTimer) {
      clearTimeout(this.encodeTimer);
    }
    const expectedDoc = this.currentDoc;
    const expectedDocGen = this.docMetricGeneration;
    this.encodeTimer = setTimeout(() => {
      this.encodeTimer = null;
      if (
        this.events.signal.aborted ||
        this.currentDoc !== expectedDoc ||
        this.docMetricGeneration !== expectedDocGen
      ) {
        return;
      }
      this.commitCurrentDocument();
    }, 350);
  }

  private commitCurrentDocument(): boolean {
    if (!this.hasPendingExport) {
      this.lastCommitError = null;
      return false;
    }
    if (!this.currentDoc || !this.bridge) {
      this.lastCommitError = '저장할 문서가 준비되지 않았습니다.';
      return false;
    }
    try {
      const { bytes, lossReport } = exportDocumentBytes(this.currentDoc, this.currentFormat);
      this.bridge.commitChange(bytes, this.currentFormat);
      this.hasPendingExport = false;
      this.lastCommitError = null;

      if (lossReport && lossReport.count > 0) {
        labelLossTextEl.textContent = `저장 반영 중 ${lossReport.count}건의 서식 변환/손실 주의 항목이 감지되었습니다.`;
        bannerLossEl.classList.add('is-visible');
        statusSaveEl.textContent = `저장 대기 (주의 ${lossReport.count}건)`;
      } else {
        statusSaveEl.textContent = '변경 반영됨 (Cmd/Ctrl+S로 디스크 저장)';
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastCommitError = message;
      statusSaveEl.textContent = `내보내기 오류: ${message}`;
      return false;
    }
  }

  private async flushPendingExport(): Promise<void> {
    if (this.encodeTimer) {
      clearTimeout(this.encodeTimer);
      this.encodeTimer = null;
    }
    if (this.hasPendingExport) {
      const committed = this.commitCurrentDocument();
      if (!committed) {
        throw new Error(this.lastCommitError ?? '문서를 내보내지 못했습니다.');
      }
    }
    if (this.bridge) {
      await this.bridge.flush();
      statusSaveEl.textContent = '저장됨';
    }
  }

  private async loadDocumentBytes(
    bytes: Uint8Array,
    fileTypeHint: SourceFormat,
    options: { preserveScroll: boolean; password?: string; isExternalReplace?: boolean }
  ): Promise<void> {
    this.exportMenu.cancelActiveExport();
    if (options.isExternalReplace) {
      if (this.encodeTimer) {
        clearTimeout(this.encodeTimer);
        this.encodeTimer = null;
      }
      this.hasPendingExport = false;
      this.docMetricGeneration += 1;
    }
    this.searchBar.clearMatches();
    const loadGen = ++this.loadGeneration;
    this.latestBytes = bytes;
    this.latestFormat = fileTypeHint;
    this.setLoading(true, '문서 레이아웃을 계산하는 중입니다...');
    modalErrorEl.classList.remove('is-open');

    // Allow one animation frame so the loading overlay renders before synchronous WASM parse
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (loadGen !== this.loadGeneration) return;
      const opened = openHwpBytes(bytes, fileTypeHint, options.password);
      modalPasswordEl.classList.remove('is-open');
      labelPasswordErrorEl.textContent = '';

      const prevDoc = this.currentDoc;
      this.currentDoc = opened.doc;
      this.currentFormat = opened.isNewBlank ? 'hwpx' : opened.sourceFormat;
      this.docMetricGeneration += 1;
      this.fontMetricGeneration = 0;

      syncCanvasMetrics(this.currentDoc, this.docMetricGeneration, ++this.fontMetricGeneration);

      const info = parseJsonSafe<DocumentInfo>(this.currentDoc.getDocumentInfo(), {
        sectionCount: this.currentDoc.getSectionCount(),
        pageCount: this.currentDoc.pageCount()
      });
      this.currentSectionCount = info.sectionCount;
      this.isDistribution = isDistributionDocument(info);

      this.editor.setDocument(null, false);
      safeFreeDocument(prevDoc);

      statusSaveEl.textContent = opened.isNewBlank ? '새 한글 문서 (미저장)' : '불러옴';

      this.viewport.mountDocument(this.currentDoc, options.preserveScroll);
      this.updateDocumentPageCountUi(this.currentDoc.pageCount());
      this.docFontsUsed = Array.isArray(info.fontsUsed) ? info.fontsUsed : [];
      this.toolbar.populateFonts(this.docFontsUsed);
      this.editor.setDocument(this.currentDoc, this.canEditDocument());
      this.toolbar.populateStyles();
      this.updateEditingBannerState();
      this.hasPendingExport = false;
      void this.startDocumentFontLoading(this.docFontsUsed);
    } catch (error) {
      if (isPasswordRequiredError(error)) {
        modalPasswordEl.classList.add('is-open');
        labelPasswordErrorEl.textContent =
          options.password !== undefined ? '비밀번호가 일치하지 않습니다.' : '';
        inputPasswordEl.focus();
      } else {
        this.showErrorModal(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (loadGen === this.loadGeneration) this.setLoading(false);
    }
  }

  private bindGlobalEvents(): void {
    const { signal } = this.events;
    window.addEventListener('pagehide', () => this.dispose(), { signal });
    byId('btn-convert-editable').addEventListener('click', () => {
      if (!this.currentDoc || this.isReadOnlyMode) return;
      const res = parseJsonSafe<{ ok?: boolean; converted?: boolean }>(
        this.currentDoc.convertToEditable(),
        {}
      );
      if (res.ok) {
        this.isDistribution = false;
        this.updateEditingBannerState();
        this.markDocumentDirty();
      }
    }, { signal });
    byId('btn-dismiss-loss').addEventListener('click', () => {
      bannerLossEl.classList.remove('is-visible');
    }, { signal });

    formPasswordEl.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.loadDocumentBytes(this.latestBytes, this.latestFormat, {
        preserveScroll: false,
        password: inputPasswordEl.value
      });
    }, { signal });

    byId('btn-error-retry').addEventListener('click', () => {
      void this.loadDocumentBytes(this.latestBytes, this.latestFormat, { preserveScroll: false });
    }, { signal });

    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        this.searchBar.open(false);
      } else if (e.key === 'Escape' && this.searchBar.isOpen()) {
        this.searchBar.close();
      }
    }, { signal });
  }

  async bootstrap(): Promise<void> {
    this.bindGlobalEvents();
    this.currentColorScheme = detectInitialColorScheme();

    this.trackSubscription(orca.on('theme', (theme) => {
      this.currentColorScheme = theme.colorScheme;
      if (this.darkPaperOverride === null) {
        void this.applySettingsFromHost();
      }
    }));

    this.trackSubscription(orca.on('editor.flush', () => this.flushPendingExport()));

    try {
      this.trackSubscription(orca.settings.onDidChange(({ key }) => {
        if (key === 'extraFontDirs') {
          void this.fontLoader.fetchCatalog().then(() => {
            if (this.events.signal.aborted) return;
            this.toolbar.populateFonts(this.docFontsUsed);
            if (this.currentDoc) {
              void this.startDocumentFontLoading(this.docFontsUsed);
            }
          });
        } else {
          void this.applySettingsFromHost();
        }
      }));
    } catch {
      // Settings listener optional when unconsented
    }

    await this.applySettingsFromHost();
    if (this.events.signal.aborted) return;
    await initRhwpEngine();
    if (this.events.signal.aborted) return;

    // Warm font catalog from worker while setting up the document bridge
    const catalogPromise = this.fontLoader.fetchCatalog().then(() => {
      if (this.events.signal.aborted) return;
      this.toolbar.populateFonts(this.docFontsUsed);
    });

    const newBridge = await startDocumentBridge({ debounceMs: 400 });
    if (this.events.signal.aborted) {
      newBridge.dispose();
      return;
    }
    this.bridge = newBridge;
    this.isReadOnlyMode = this.bridge.readOnly;

    this.bridge.onExternalReplace((next) => {
      void this.loadDocumentBytes(next.bytes, next.fileType, {
        preserveScroll: true,
        isExternalReplace: true
      });
    });

    await catalogPromise;
    if (this.events.signal.aborted) return;
    await this.loadDocumentBytes(this.bridge.current.bytes, this.bridge.current.fileType, {
      preserveScroll: false
    });
  }

  dispose(): void {
    this.events.abort();
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.loadGeneration += 1;
    if (this.encodeTimer) {
      clearTimeout(this.encodeTimer);
      this.encodeTimer = null;
    }
    this.fontLoadGeneration += 1;
    this.exportMenu.cancelActiveExport();
    this.exportMenu.dispose();
    this.searchBar.dispose();
    this.toolbar.dispose();
    this.fontLoader.dispose();
    this.editor.dispose();
    this.viewport.dispose();
    safeFreeDocument(this.currentDoc);
    this.currentDoc = null;
    this.bridge?.dispose();
    this.bridge = null;
  }
}

const app = new HwpEditorApp();
void app.bootstrap().catch((error) => {
  app.setLoading(false);
  app.showErrorModal(error instanceof Error ? error.message : String(error));
});
