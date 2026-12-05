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
  safeFreeDocument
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

let bridge: DocumentBridge | null = null;
let currentDoc: HwpDocument | null = null;
let currentFormat: SourceFormat = 'hwpx';
let latestBytes: Uint8Array = new Uint8Array(0);
let isReadOnlyMode = false;
let isDistribution = false;
let manualViewOnly = false;
let darkPaperOverride: boolean | null = null;
let currentColorScheme: 'light' | 'dark' = 'dark';
let encodeTimer: ReturnType<typeof setTimeout> | null = null;
let hasPendingExport = false;
let fontLoadGeneration = 0;
let docFontsUsed: string[] = [];

const fontLoader = new HostFontLoader();

function canEditDocument(): boolean {
  return Boolean(currentDoc && !isReadOnlyMode && !isDistribution && !manualViewOnly);
}

function setLoading(open: boolean, text?: string): void {
  if (text) loadingLabelEl.textContent = text;
  loadingEl.classList.toggle('is-open', open);
}

function showErrorModal(message: string): void {
  labelErrorDetailEl.textContent = message;
  modalErrorEl.classList.add('is-open');
}

function markDocumentDirty(): void {
  hasPendingExport = true;
  scheduleCommit();
}

const viewport = new PageViewport(scrollEl, pagesEl, {
  onPageChange: (pageIndex) => {
    toolbar.setCurrentPage(pageIndex);
    sidebar.setCurrentPage(pageIndex);
  },
  onZoomChange: (_scale, mode) => {
    toolbar.setZoomValue(mode);
  },
  onExternalLinkClick: (url) => {
    void orca.shell?.openExternal(url);
  }
});

const sidebar = new OutlineSidebar(sidebarEl, (pageIndex, section, paragraph) => {
  viewport.scrollToPage(pageIndex);
  if (typeof section === 'number' && typeof paragraph === 'number') {
    editor.jumpToParagraph(section, paragraph);
  }
});

const editor = new EditorController(pagesEl, viewport, imeEl, {
  onMutated: () => {
    statusSaveEl.textContent = '편집 중...';
    markDocumentDirty();
  },
  onToolbarStateChange: (state) => toolbar.syncState(state),
  onDistributionBlocked: () => {
    isDistribution = true;
    bannerDistEl.classList.add('is-visible');
    editor.setEditingEnabled(false);
    updateEditingBannerState();
  },
  onOpenFind: (withReplace) => searchBar.open(withReplace),
  onRequestFlush: () => {
    void flushPendingExport();
  }
});

const searchBar = new SearchBarController({
  viewport,
  getDocument: () => currentDoc,
  canEdit: canEditDocument,
  onDocumentMutated: markDocumentDirty
});

const exportMenu = new ExportMenuController({
  viewport,
  getDocument: () => currentDoc,
  getBaseName: () => deriveDocumentBaseName(currentDoc, bridge?.fileName),
  getStatusText: () => statusSaveEl.textContent ?? '',
  setStatusText: (text) => {
    statusSaveEl.textContent = text;
  },
  showError: showErrorModal
});

const toolbar = new ToolbarController({
  scrollEl,
  viewport,
  sidebar,
  editor,
  fontLoader,
  getDocument: () => currentDoc,
  getStatusText: () => statusSaveEl.textContent ?? '',
  setStatusText: (text) => {
    statusSaveEl.textContent = text;
  },
  onToggleViewOnly: () => {
    manualViewOnly = !manualViewOnly;
    updateEditingBannerState();
  },
  onToggleDarkPaper: () => {
    const next = !(darkPaperOverride ?? pagesEl.classList.contains('hwp-dark-paper'));
    darkPaperOverride = next;
    viewport.setDarkPaper(next);
    toolbar.setDarkPaperActive(next);
  }
});

function updateEditingBannerState(): void {
  const canEdit = canEditDocument();
  editor.setEditingEnabled(canEdit);
  toolbar.setEditingMode(canEdit, isReadOnlyMode || isDistribution);
  bannerDistEl.classList.toggle('is-visible', isDistribution);
}

function startDocumentFontLoading(fontsUsed: readonly string[]): void {
  const gen = ++fontLoadGeneration;
  if (fontsUsed.length === 0) return;

  void fontLoader.loadDocumentFonts(fontsUsed, (loaded, total, isFinal) => {
    if (gen !== fontLoadGeneration || !currentDoc || loaded === 0) {
      return;
    }
    resetMeasureFontCache();
    try {
      currentDoc.reflowLinesegs();
    } catch {
      // Ignore reflow errors on unsupported docs
    }
    viewport.syncDocumentPages(currentDoc, 0);
    statusSaveEl.textContent = isFinal
      ? `한컴 글꼴 ${loaded}/${total}종 적용됨`
      : `한컴 글꼴 ${loaded}/${total}종 불러오는 중...`;
  });
}

async function applySettingsFromHost(): Promise<void> {
  try {
    const zoom = await orca.settings.get('defaultZoom');
    if (zoom === 'fit-width' || zoom === 'fit-page') {
      viewport.setZoom(zoom);
    } else if (typeof zoom === 'string') {
      const numeric = Number(zoom) / 100;
      if (Number.isFinite(numeric) && numeric >= 0.4) {
        viewport.setZoom(numeric);
      }
    }
  } catch {
    // Ignore when settings:own is unavailable in fallback test
  }

  try {
    const darkPaper = await orca.settings.get('darkPaperInDarkMode');
    if (darkPaperOverride === null) {
      const enabled = Boolean(darkPaper) && currentColorScheme === 'dark';
      viewport.setDarkPaper(enabled);
      toolbar.setDarkPaperActive(enabled);
    }
  } catch {
    // Ignore default fallback
  }
}

function scheduleCommit(): void {
  if (encodeTimer) {
    clearTimeout(encodeTimer);
  }
  encodeTimer = setTimeout(() => {
    encodeTimer = null;
    commitCurrentDocument();
  }, 350);
}

function commitCurrentDocument(): boolean {
  if (!currentDoc || !bridge || !hasPendingExport) {
    return false;
  }
  try {
    const { bytes, lossReport } = exportDocumentBytes(currentDoc, currentFormat);
    latestBytes = bytes;
    hasPendingExport = false;
    bridge.commitChange(bytes, currentFormat);

    if (lossReport && lossReport.count > 0) {
      labelLossTextEl.textContent = `저장 반영 중 ${lossReport.count}건의 서식 변환/손실 주의 항목이 감지되었습니다.`;
      bannerLossEl.classList.add('is-visible');
      statusSaveEl.textContent = `저장 대기 (주의 ${lossReport.count}건)`;
    } else {
      statusSaveEl.textContent = '변경 반영됨 (Cmd/Ctrl+S로 디스크 저장)';
    }
    return true;
  } catch (error) {
    statusSaveEl.textContent = `내보내기 오류: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return false;
  }
}

async function flushPendingExport(): Promise<void> {
  if (encodeTimer) {
    clearTimeout(encodeTimer);
    encodeTimer = null;
  }
  if (hasPendingExport) {
    commitCurrentDocument();
  }
  if (bridge) {
    await bridge.flush();
    statusSaveEl.textContent = '저장됨';
  }
}

async function loadDocumentBytes(
  bytes: Uint8Array,
  fileTypeHint: SourceFormat,
  options: { preserveScroll: boolean; password?: string }
): Promise<void> {
  exportMenu.clearPendingPdf();
  searchBar.clearMatches();
  latestBytes = bytes;
  setLoading(true, '문서 레이아웃을 계산하는 중입니다...');
  modalErrorEl.classList.remove('is-open');

  // Allow one animation frame so the loading overlay renders before synchronous WASM parse
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  try {
    const opened = openHwpBytes(bytes, fileTypeHint, options.password);
    modalPasswordEl.classList.remove('is-open');
    labelPasswordErrorEl.textContent = '';

    const prevDoc = currentDoc;
    currentDoc = opened.doc;
    currentFormat = opened.isNewBlank ? 'hwpx' : opened.sourceFormat;

    const info = parseJsonSafe<DocumentInfo>(currentDoc.getDocumentInfo(), {
      sectionCount: currentDoc.getSectionCount(),
      pageCount: currentDoc.pageCount()
    });
    isDistribution = isDistributionDocument(info);

    editor.setDocument(null, false);
    safeFreeDocument(prevDoc);

    const pageCount = currentDoc.pageCount();
    toolbar.setDocumentHeader(currentFormat, pageCount);
    statusDocEl.textContent = `${currentFormat.toUpperCase()} · ${info.sectionCount}구역 · ${pageCount}페이지`;
    statusSaveEl.textContent = opened.isNewBlank ? '새 한글 문서 (미저장)' : '불러옴';

    viewport.mountDocument(currentDoc, options.preserveScroll);
    sidebar.setDocument(currentDoc);
    docFontsUsed = Array.isArray(info.fontsUsed) ? info.fontsUsed : [];
    toolbar.populateFonts(docFontsUsed);
    editor.setDocument(currentDoc, canEditDocument());
    toolbar.populateStyles();
    updateEditingBannerState();
    hasPendingExport = false;
    startDocumentFontLoading(docFontsUsed);
  } catch (error) {
    if (isPasswordRequiredError(error)) {
      modalPasswordEl.classList.add('is-open');
      labelPasswordErrorEl.textContent =
        options.password !== undefined ? '비밀번호가 일치하지 않습니다.' : '';
      inputPasswordEl.focus();
    } else {
      showErrorModal(error instanceof Error ? error.message : String(error));
    }
  } finally {
    setLoading(false);
  }
}

function bindGlobalEvents(): void {
  byId('btn-convert-editable').addEventListener('click', () => {
    if (!currentDoc || isReadOnlyMode) return;
    const res = parseJsonSafe<{ ok?: boolean; converted?: boolean }>(
      currentDoc.convertToEditable(),
      {}
    );
    if (res.ok) {
      isDistribution = false;
      updateEditingBannerState();
      markDocumentDirty();
    }
  });
  byId('btn-dismiss-loss').addEventListener('click', () => {
    bannerLossEl.classList.remove('is-visible');
  });

  formPasswordEl.addEventListener('submit', (e) => {
    e.preventDefault();
    void loadDocumentBytes(latestBytes, currentFormat, {
      preserveScroll: false,
      password: inputPasswordEl.value
    });
  });

  byId('btn-error-retry').addEventListener('click', () => {
    void loadDocumentBytes(latestBytes, currentFormat, { preserveScroll: false });
  });

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      searchBar.open(false);
    } else if (e.key === 'Escape' && searchBar.isOpen()) {
      searchBar.close();
    }
  });
}

async function bootstrap(): Promise<void> {
  bindGlobalEvents();
  currentColorScheme = detectInitialColorScheme();

  orca.on('theme', (theme) => {
    currentColorScheme = theme.colorScheme;
    if (darkPaperOverride === null) {
      void applySettingsFromHost();
    }
  });

  orca.on('editor.flush', () => flushPendingExport());

  try {
    orca.settings.onDidChange(({ key }) => {
      if (key === 'extraFontDirs') {
        void fontLoader.fetchCatalog().then(() => {
          toolbar.populateFonts(docFontsUsed);
          if (docFontsUsed.length > 0) {
            startDocumentFontLoading(docFontsUsed);
          }
        });
      } else {
        void applySettingsFromHost();
      }
    });
  } catch {
    // Settings listener optional when unconsented
  }

  await applySettingsFromHost();
  await initRhwpEngine();

  // Warm font catalog from worker while setting up document bridge
  const catalogPromise = fontLoader.fetchCatalog().then(() => {
    toolbar.populateFonts(docFontsUsed);
  });

  bridge = await startDocumentBridge({ debounceMs: 400 });
  isReadOnlyMode = bridge.readOnly;

  bridge.onExternalReplace((next) => {
    void loadDocumentBytes(next.bytes, next.fileType, { preserveScroll: true });
  });

  await catalogPromise;
  await loadDocumentBytes(bridge.current.bytes, bridge.current.fileType, {
    preserveScroll: false
  });
}

window.addEventListener('pagehide', () => {
  if (encodeTimer) {
    clearTimeout(encodeTimer);
    encodeTimer = null;
  }
  fontLoadGeneration += 1;
  exportMenu.dispose();
  searchBar.dispose();
  toolbar.dispose();
  fontLoader.dispose();
  editor.dispose();
  viewport.dispose();
  safeFreeDocument(currentDoc);
  currentDoc = null;
  bridge?.dispose();
  bridge = null;
});

void bootstrap().catch((error) => {
  setLoading(false);
  showErrorModal(error instanceof Error ? error.message : String(error));
});
