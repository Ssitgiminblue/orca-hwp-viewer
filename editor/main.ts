import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { createDocumentBridgeState } from './main-helpers';
import { startDocumentBridge, type DocumentBridge } from './document-bridge';
import { EditorController, type ToolbarState } from './editor-controller';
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
import {
  exportPageSvg,
  exportToMarkdown,
  exportToPlainText,
  exportToStandaloneHtml
} from './exporter';
import { HostFontLoader } from './font-loader';
import { OutlineSidebar } from './outline';
import { exportDocumentToPdfBytes } from './pdf-export';
import { PageViewport } from './renderer';
import {
  findAllMatches,
  getMatchHighlightRects,
  getMatchPageIndex,
  replaceAllMatches,
  replaceMatchAt
} from './search';
import type { DocumentInfo, SearchMatch, SourceFormat, ZoomMode } from './types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element: #${id}`);
  }
  return el as T;
}

const scrollEl = byId<HTMLElement>('scroll-viewport');
const pagesEl = byId<HTMLElement>('pages-container');
const imeEl = byId<HTMLTextAreaElement>('ime-input');
const sidebarEl = byId<HTMLElement>('sidebar');
const formatBarEl = byId<HTMLElement>('format-bar');
const searchBarEl = byId<HTMLElement>('search-bar');
const replaceGroupEl = byId<HTMLElement>('replace-group');
const loadingEl = byId<HTMLElement>('loading-overlay');
const loadingLabelEl = byId<HTMLElement>('label-loading');

const badgeFormatEl = byId<HTMLElement>('badge-format');
const inputPageEl = byId<HTMLInputElement>('input-page');
const labelPageTotalEl = byId<HTMLElement>('label-page-total');
const selectZoomEl = byId<HTMLSelectElement>('select-zoom');
const btnToggleEditEl = byId<HTMLButtonElement>('btn-toggle-edit');
const btnDarkPaperEl = byId<HTMLButtonElement>('btn-dark-paper');
const menuExportEl = byId<HTMLElement>('menu-export');
const menuTableInsertEl = byId<HTMLElement>('menu-table-insert');
const groupTableEditEl = byId<HTMLElement>('group-table-edit');

const btnUndoEl = byId<HTMLButtonElement>('btn-undo');
const btnRedoEl = byId<HTMLButtonElement>('btn-redo');
const selectStyleEl = byId<HTMLSelectElement>('select-style');
const selectFontFamilyEl = byId<HTMLSelectElement>('select-font-family');
const selectFontSizeEl = byId<HTMLSelectElement>('select-font-size');
const btnBoldEl = byId<HTMLButtonElement>('btn-bold');
const btnItalicEl = byId<HTMLButtonElement>('btn-italic');
const btnUnderlineEl = byId<HTMLButtonElement>('btn-underline');
const btnStrikeEl = byId<HTMLButtonElement>('btn-strike');
const inputTextColorEl = byId<HTMLInputElement>('input-text-color');
const inputShadeColorEl = byId<HTMLInputElement>('input-shade-color');
const selectLineSpacingEl = byId<HTMLSelectElement>('select-line-spacing');

const bannerDistEl = byId<HTMLElement>('banner-distribution');
const bannerLossEl = byId<HTMLElement>('banner-loss');
const labelLossTextEl = byId<HTMLElement>('label-loss-text');
const bannerPdfReadyEl = byId<HTMLElement>('banner-pdf-ready');
const labelPdfReadyEl = byId<HTMLElement>('label-pdf-ready');

const inputSearchQueryEl = byId<HTMLInputElement>('input-search-query');
const chkSearchCaseEl = byId<HTMLInputElement>('chk-search-case');
const labelSearchCountEl = byId<HTMLElement>('label-search-count');
const inputReplaceTextEl = byId<HTMLInputElement>('input-replace-text');

const modalPasswordEl = byId<HTMLElement>('modal-password');
const formPasswordEl = byId<HTMLFormElement>('form-password');
const inputPasswordEl = byId<HTMLInputElement>('input-password');
const labelPasswordErrorEl = byId<HTMLElement>('label-password-error');
const modalErrorEl = byId<HTMLElement>('modal-error');
const labelErrorDetailEl = byId<HTMLElement>('label-error-detail');

const statusDocEl = byId<HTMLElement>('status-doc');
const statusCursorEl = byId<HTMLElement>('status-cursor');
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
let isExportingPdf = false;
let pendingPdfBuffer: ArrayBuffer | null = null;

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

function clearPendingPdf(): void {
  pendingPdfBuffer = null;
  bannerPdfReadyEl.classList.remove('is-visible');
}

const fontLoader = new HostFontLoader();

let searchMatches: SearchMatch[] = [];
let activeSearchIdx = -1;

const viewport = new PageViewport(scrollEl, pagesEl, {
  onPageChange: (pageIndex) => {
    inputPageEl.value = String(pageIndex + 1);
    sidebar.setCurrentPage(pageIndex);
  },
  onZoomChange: (_scale, mode) => {
    selectZoomEl.value = typeof mode === 'string' ? mode : String(mode);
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
    hasPendingExport = true;
    statusSaveEl.textContent = '편집 중...';
    scheduleCommit();
  },
  onToolbarStateChange: (state) => syncToolbarUi(state),
  onDistributionBlocked: () => {
    isDistribution = true;
    bannerDistEl.classList.add('is-visible');
    editor.setEditingEnabled(false);
    updateEditingBannerState();
  },
  onOpenFind: (withReplace) => openSearchBar(withReplace),
  onRequestFlush: () => {
    void flushPendingExport();
  }
});

function setLoading(open: boolean, text?: string): void {
  if (text) loadingLabelEl.textContent = text;
  loadingEl.classList.toggle('is-open', open);
}

function showErrorModal(message: string): void {
  labelErrorDetailEl.textContent = message;
  modalErrorEl.classList.add('is-open');
}

function updateEditingBannerState(): void {
  const canEdit = Boolean(currentDoc && !isReadOnlyMode && !isDistribution && !manualViewOnly);
  editor.setEditingEnabled(canEdit);
  formatBarEl.classList.toggle('is-hidden', !canEdit);
  btnToggleEditEl.classList.toggle('is-active', canEdit);
  btnToggleEditEl.textContent = canEdit ? '편집 모드' : '읽기 전용';
  btnToggleEditEl.disabled = isReadOnlyMode || isDistribution;
  bannerDistEl.classList.toggle('is-visible', isDistribution);
}

function syncToolbarUi(state: ToolbarState): void {
  btnUndoEl.disabled = !state.canUndo || !state.editingEnabled;
  btnRedoEl.disabled = !state.canRedo || !state.editingEnabled;
  btnBoldEl.classList.toggle('is-active', Boolean(state.charProps.bold));
  btnItalicEl.classList.toggle('is-active', Boolean(state.charProps.italic));
  btnUnderlineEl.classList.toggle('is-active', Boolean(state.charProps.underline));
  btnStrikeEl.classList.toggle('is-active', Boolean(state.charProps.strikethrough));

  if (typeof state.charProps.fontSize === 'number' && state.charProps.fontSize > 0) {
    const pt = String(Math.round(state.charProps.fontSize / 100));
    if (Array.from(selectFontSizeEl.options).some((o) => o.value === pt)) {
      selectFontSizeEl.value = pt;
    }
  }
  if (state.charProps.textColor && /^#[0-9a-f]{6}$/i.test(state.charProps.textColor)) {
    inputTextColorEl.value = state.charProps.textColor;
  }
  if (state.charProps.shadeColor && /^#[0-9a-f]{6}$/i.test(state.charProps.shadeColor)) {
    inputShadeColorEl.value = state.charProps.shadeColor;
  }
  if (typeof state.paraProps.lineSpacing === 'number') {
    const ls = String(Math.round(state.paraProps.lineSpacing));
    if (Array.from(selectLineSpacingEl.options).some((o) => o.value === ls)) {
      selectLineSpacingEl.value = ls;
    }
  }
  const alignButtons = formatBarEl.querySelectorAll<HTMLButtonElement>('[data-align]');
  for (const btn of alignButtons) {
    btn.classList.toggle('is-active', btn.dataset.align === state.paraProps.alignment);
  }
  if (Array.from(selectStyleEl.options).some((o) => Number(o.value) === state.styleId)) {
    selectStyleEl.value = String(state.styleId);
  }
  if (state.charProps.fontFamily) {
    ensureFontOptionSelected(state.charProps.fontFamily);
  }
  groupTableEditEl.style.display = state.inTable ? 'inline-flex' : 'none';
  statusCursorEl.textContent = state.cursorLabel;
}

function populateStyleSelect(): void {
  selectStyleEl.innerHTML = '';
  for (const st of editor.getStyleList()) {
    const opt = document.createElement('option');
    opt.value = String(st.id);
    opt.textContent = st.name || st.englishName || `스타일 ${st.id}`;
    selectStyleEl.appendChild(opt);
  }
}

function appendFontGroup(label: string, names: string[], seen: Set<string>): void {
  const unique = names.filter((n) => {
    const k = n.trim();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (unique.length === 0) return;

  const group = document.createElement('optgroup');
  group.label = label;
  for (const name of unique) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    group.appendChild(opt);
  }
  selectFontFamilyEl.appendChild(group);
}

function populateFontSelect(extraDocFonts: readonly string[] = []): void {
  const prevValue = selectFontFamilyEl.value;
  selectFontFamilyEl.innerHTML = '';
  const seen = new Set<string>();
  const catalog = fontLoader.getCatalog();

  appendFontGroup('문서 사용 글꼴', [...extraDocFonts], seen);

  const hancomNames = catalog.families
    .filter((f) => f.source === 'hancom')
    .map((f) => f.name);
  const otherNames = catalog.families
    .filter((f) => f.source !== 'hancom')
    .map((f) => f.name);

  if (hancomNames.length > 0) {
    appendFontGroup('설치된 한컴오피스 글꼴', hancomNames, seen);
  } else {
    appendFontGroup(
      '기본 한글 글꼴',
      ['함초롬바탕', '함초롬돋움', '한컴바탕', '한컴돋움', '맑은 고딕'],
      seen
    );
  }
  appendFontGroup('사용자 · 시스템 글꼴', otherNames, seen);

  if (prevValue && Array.from(selectFontFamilyEl.options).some((o) => o.value === prevValue)) {
    selectFontFamilyEl.value = prevValue;
  }
}

function ensureFontOptionSelected(fontFamily: string): void {
  const trimmed = fontFamily.trim();
  if (!trimmed) return;
  const existing = Array.from(selectFontFamilyEl.options).find((o) => o.value === trimmed);
  if (existing) {
    selectFontFamilyEl.value = trimmed;
    return;
  }
  let docGroup = selectFontFamilyEl.querySelector<HTMLOptGroupElement>('optgroup[label="문서 사용 글꼴"]');
  if (!docGroup) {
    docGroup = document.createElement('optgroup');
    docGroup.label = '문서 사용 글꼴';
    selectFontFamilyEl.prepend(docGroup);
  }
  const opt = document.createElement('option');
  opt.value = trimmed;
  opt.textContent = trimmed;
  docGroup.appendChild(opt);
  selectFontFamilyEl.value = trimmed;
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
      btnDarkPaperEl.classList.toggle('is-active', enabled);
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
  clearPendingPdf();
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
    badgeFormatEl.textContent = currentFormat.toUpperCase();
    inputPageEl.max = String(Math.max(1, pageCount));
    labelPageTotalEl.textContent = `/ ${Math.max(1, pageCount)}`;
    statusDocEl.textContent = `${currentFormat.toUpperCase()} · ${info.sectionCount}구역 · ${pageCount}페이지`;
    statusSaveEl.textContent = opened.isNewBlank ? '새 한글 문서 (미저장)' : '불러옴';

    viewport.mountDocument(currentDoc, options.preserveScroll);
    sidebar.setDocument(currentDoc);
    docFontsUsed = Array.isArray(info.fontsUsed) ? info.fontsUsed : [];
    populateFontSelect(docFontsUsed);
    editor.setDocument(currentDoc, !isReadOnlyMode && !isDistribution && !manualViewOnly);
    populateStyleSelect();
    if (selectStyleEl.options.length > 0) {
      selectStyleEl.selectedIndex = 0;
    }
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

function openSearchBar(withReplace: boolean): void {
  searchBarEl.classList.add('is-open');
  replaceGroupEl.classList.toggle('is-open', withReplace);
  inputSearchQueryEl.focus();
  inputSearchQueryEl.select();
}

function runSearch(jumpToFirst = true): void {
  if (!currentDoc) return;
  const query = inputSearchQueryEl.value;
  if (!query) {
    searchMatches = [];
    activeSearchIdx = -1;
    labelSearchCountEl.textContent = '0 / 0';
    viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
    return;
  }

  searchMatches = findAllMatches(currentDoc, query, chkSearchCaseEl.checked);
  if (searchMatches.length === 0) {
    activeSearchIdx = -1;
    labelSearchCountEl.textContent = '0 / 0';
    viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
    return;
  }

  if (jumpToFirst || activeSearchIdx >= searchMatches.length || activeSearchIdx < 0) {
    activeSearchIdx = 0;
  }
  focusActiveSearchMatch();
}

function focusActiveSearchMatch(): void {
  if (!currentDoc || activeSearchIdx < 0 || activeSearchIdx >= searchMatches.length) {
    return;
  }
  const match = searchMatches[activeSearchIdx];
  const pageIdx = getMatchPageIndex(currentDoc, match);
  labelSearchCountEl.textContent = `${activeSearchIdx + 1} / ${searchMatches.length}`;
  const rects = getMatchHighlightRects(currentDoc, match);
  viewport.setOverlays({ searchMatches: rects, activeSearchPage: pageIdx });
  viewport.scrollToPage(pageIdx);
}

function bindEvents(): void {
  byId('btn-sidebar').addEventListener('click', () => {
    sidebar.setVisible(!sidebar.isVisible());
  });
  byId('btn-prev-page').addEventListener('click', () => {
    viewport.scrollToPage(viewport.getCurrentPage() - 1);
  });
  byId('btn-next-page').addEventListener('click', () => {
    viewport.scrollToPage(viewport.getCurrentPage() + 1);
  });
  inputPageEl.addEventListener('change', () => {
    const target = Math.max(1, Number(inputPageEl.value || 1)) - 1;
    viewport.scrollToPage(target);
  });

  selectZoomEl.addEventListener('change', () => {
    const val = selectZoomEl.value;
    const mode: ZoomMode =
      val === 'fit-width' || val === 'fit-page' ? val : Number(val);
    viewport.setZoom(mode);
  });
  byId('btn-zoom-out').addEventListener('click', () => {
    viewport.setZoom(Math.max(0.4, Number((viewport.getZoomScale() - 0.15).toFixed(2))));
  });
  byId('btn-zoom-in').addEventListener('click', () => {
    viewport.setZoom(Math.min(3.0, Number((viewport.getZoomScale() + 0.15).toFixed(2))));
  });
  scrollEl.addEventListener(
    'wheel',
    (event) => {
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.1 : -0.1;
        viewport.setZoom(Math.max(0.4, Math.min(3.0, Number((viewport.getZoomScale() + delta).toFixed(2)))));
      }
    },
    { passive: false }
  );

  btnToggleEditEl.addEventListener('click', () => {
    manualViewOnly = !manualViewOnly;
    updateEditingBannerState();
  });

  btnDarkPaperEl.addEventListener('click', () => {
    const next = !(darkPaperOverride ?? pagesEl.classList.contains('hwp-dark-paper'));
    darkPaperOverride = next;
    viewport.setDarkPaper(next);
    btnDarkPaperEl.classList.toggle('is-active', next);
  });

  byId('btn-search').addEventListener('click', () => openSearchBar(false));
  byId('btn-search-close').addEventListener('click', () => {
    searchBarEl.classList.remove('is-open');
    viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
  });
  byId('btn-toggle-replace').addEventListener('click', () => {
    replaceGroupEl.classList.toggle('is-open');
  });
  inputSearchQueryEl.addEventListener('input', () => runSearch(true));
  chkSearchCaseEl.addEventListener('change', () => runSearch(true));
  inputSearchQueryEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) byId('btn-search-prev').click();
      else byId('btn-search-next').click();
    } else if (e.key === 'Escape') {
      byId('btn-search-close').click();
    }
  });
  byId('btn-search-next').addEventListener('click', () => {
    if (searchMatches.length === 0) return runSearch(true);
    activeSearchIdx = (activeSearchIdx + 1) % searchMatches.length;
    focusActiveSearchMatch();
  });
  byId('btn-search-prev').addEventListener('click', () => {
    if (searchMatches.length === 0) return runSearch(true);
    activeSearchIdx = (activeSearchIdx - 1 + searchMatches.length) % searchMatches.length;
    focusActiveSearchMatch();
  });

  byId('btn-replace-one').addEventListener('click', () => {
    if (!currentDoc || isReadOnlyMode || isDistribution || manualViewOnly) return;
    if (activeSearchIdx < 0 || activeSearchIdx >= searchMatches.length) return;
    const match = searchMatches[activeSearchIdx];
    if (replaceMatchAt(currentDoc, match, inputReplaceTextEl.value)) {
      const pageIdx = getMatchPageIndex(currentDoc, match);
      viewport.syncDocumentPages(currentDoc, pageIdx);
      hasPendingExport = true;
      scheduleCommit();
      runSearch(false);
    }
  });
  byId('btn-replace-all').addEventListener('click', () => {
    if (!currentDoc || isReadOnlyMode || isDistribution || manualViewOnly) return;
    const count = replaceAllMatches(
      currentDoc,
      inputSearchQueryEl.value,
      inputReplaceTextEl.value,
      chkSearchCaseEl.checked
    );
    if (count > 0) {
      viewport.syncDocumentPages(currentDoc, 0);
      hasPendingExport = true;
      scheduleCommit();
      runSearch(true);
    }
  });

  // Popover toggles
  byId('btn-export-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    menuTableInsertEl.classList.remove('is-open');
    menuExportEl.classList.toggle('is-open');
  });
  byId('btn-table-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    menuExportEl.classList.remove('is-open');
    menuTableInsertEl.classList.toggle('is-open');
  });
  document.addEventListener('click', (e) => {
    const target = e.target as Element | null;
    if (!target?.closest('.hwp-menu-wrap')) {
      menuExportEl.classList.remove('is-open');
      menuTableInsertEl.classList.remove('is-open');
    }
  });

  // Export actions (called directly inside click gesture for orca.files.saveAs)
  menuExportEl.addEventListener('click', async (e) => {
    const btn = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-export]');
    if (!btn || !currentDoc || !orca.files) return;
    const kind = btn.dataset.export;
    menuExportEl.classList.remove('is-open');
    const base = 'document';
    if (kind === 'pdf') {
      if (isExportingPdf) return;
      clearPendingPdf();
      isExportingPdf = true;
      const prevStatus = statusSaveEl.textContent ?? '저장됨';
      try {
        const pdfBytes = await exportDocumentToPdfBytes(currentDoc, {
          onProgress: (page, total) => {
            statusSaveEl.textContent = `PDF 생성 중 (${page}/${total})...`;
          }
        });
        const ab = toExactArrayBuffer(pdfBytes);
        try {
          const res = await orca.files.saveAs({
            suggestedName: `${base}.pdf`,
            mimeType: 'application/pdf',
            data: ab
          });
          statusSaveEl.textContent = res.status === 'saved' ? 'PDF 저장됨' : prevStatus;
        } catch {
          pendingPdfBuffer = ab;
          const mb = (ab.byteLength / (1024 * 1024)).toFixed(1);
          labelPdfReadyEl.textContent = `PDF(${mb} MB)가 준비되었습니다. 저장 버튼을 눌러 주세요.`;
          bannerPdfReadyEl.classList.add('is-visible');
          statusSaveEl.textContent = 'PDF 저장 대기 중';
        }
      } catch (error) {
        statusSaveEl.textContent = prevStatus;
        showErrorModal(
          error instanceof Error ? `PDF 생성 실패: ${error.message}` : String(error)
        );
      } finally {
        isExportingPdf = false;
      }
    } else if (kind === 'md') {
      await orca.files.saveAs({
        suggestedName: `${base}.md`,
        mimeType: 'text/markdown',
        data: exportToMarkdown(currentDoc)
      });
    } else if (kind === 'txt') {
      await orca.files.saveAs({
        suggestedName: `${base}.txt`,
        mimeType: 'text/plain',
        data: exportToPlainText(currentDoc)
      });
    } else if (kind === 'html') {
      await orca.files.saveAs({
        suggestedName: `${base}.html`,
        mimeType: 'text/html',
        data: exportToStandaloneHtml(currentDoc, '한글 문서')
      });
    } else if (kind === 'svg') {
      await orca.files.saveAs({
        suggestedName: `${base}-page-${viewport.getCurrentPage() + 1}.svg`,
        mimeType: 'image/svg+xml',
        data: exportPageSvg(currentDoc, viewport.getCurrentPage())
      });
    } else if (kind === 'hwpx') {
      const { bytes } = exportDocumentBytes(currentDoc, 'hwpx');
      await orca.files.saveAs({
        suggestedName: `${base}.hwpx`,
        mimeType: 'application/hwpx+zip',
        data: toExactArrayBuffer(bytes)
      });
    }
  });

  // Formatting buttons
  btnUndoEl.addEventListener('click', () => editor.undo());
  btnRedoEl.addEventListener('click', () => editor.redo());
  btnBoldEl.addEventListener('click', () => {
    editor.toggleCharFlag('bold');
    const currentFont = selectFontFamilyEl.value;
    if (currentFont) {
      void fontLoader.ensureSecondaryWeightsLoaded(currentFont).then((loaded) => {
        if (loaded && currentDoc) {
          resetMeasureFontCache();
          viewport.syncDocumentPages(currentDoc, 0);
        }
      });
    }
  });
  btnItalicEl.addEventListener('click', () => editor.toggleCharFlag('italic'));
  btnUnderlineEl.addEventListener('click', () => editor.toggleCharFlag('underline'));
  btnStrikeEl.addEventListener('click', () => editor.toggleCharFlag('strikethrough'));

  selectStyleEl.addEventListener('change', () => {
    editor.applyStyle(Number(selectStyleEl.value));
  });
  selectFontFamilyEl.addEventListener('change', async () => {
    const fontName = selectFontFamilyEl.value;
    if (!fontName) return;
    const prevStatus = statusSaveEl.textContent;
    statusSaveEl.textContent = `${fontName} 글꼴 적용 중...`;
    const loaded = await fontLoader.ensureFamilyLoaded(fontName, { primaryOnly: true });
    if (loaded) {
      resetMeasureFontCache();
    }
    editor.applyFontFamily(fontName);
    if (statusSaveEl.textContent === `${fontName} 글꼴 적용 중...`) {
      statusSaveEl.textContent = prevStatus ?? '저장됨';
    }
  });
  selectFontSizeEl.addEventListener('change', () => {
    editor.applyCharFormat({ fontSize: Math.round(Number(selectFontSizeEl.value) * 100) });
  });
  inputTextColorEl.addEventListener('change', () => {
    editor.applyCharFormat({ textColor: inputTextColorEl.value });
  });
  inputShadeColorEl.addEventListener('change', () => {
    editor.applyCharFormat({ shadeColor: inputShadeColorEl.value });
  });
  selectLineSpacingEl.addEventListener('change', () => {
    editor.setLineSpacing(Number(selectLineSpacingEl.value));
  });
  for (const btn of formatBarEl.querySelectorAll<HTMLButtonElement>('[data-align]')) {
    btn.addEventListener('click', () => {
      const align = btn.dataset.align as 'left' | 'center' | 'right' | 'justify' | undefined;
      if (align) editor.setAlignment(align);
    });
  }

  byId('btn-table-create').addEventListener('click', () => {
    const rows = Number(byId<HTMLInputElement>('input-table-rows').value || 3);
    const cols = Number(byId<HTMLInputElement>('input-table-cols').value || 3);
    menuTableInsertEl.classList.remove('is-open');
    editor.insertTable(rows, cols);
  });
  byId('btn-row-add').addEventListener('click', () => editor.insertTableRow(true));
  byId('btn-row-del').addEventListener('click', () => editor.deleteTableRow());
  byId('btn-col-add').addEventListener('click', () => editor.insertTableCol(true));
  byId('btn-col-del').addEventListener('click', () => editor.deleteTableCol());

  byId('btn-convert-editable').addEventListener('click', () => {
    if (!currentDoc || isReadOnlyMode) return;
    const res = parseJsonSafe<{ ok?: boolean; converted?: boolean }>(
      currentDoc.convertToEditable(),
      {}
    );
    if (res.ok) {
      isDistribution = false;
      updateEditingBannerState();
      hasPendingExport = true;
      scheduleCommit();
    }
  });
  byId('btn-dismiss-loss').addEventListener('click', () => {
    bannerLossEl.classList.remove('is-visible');
  });
  byId('btn-save-pending-pdf').addEventListener('click', async () => {
    const ab = pendingPdfBuffer;
    if (!ab || !orca.files) return;
    const res = await orca.files.saveAs({
      suggestedName: 'document.pdf',
      mimeType: 'application/pdf',
      data: ab
    });
    if (res.status === 'saved') {
      clearPendingPdf();
      statusSaveEl.textContent = 'PDF 저장됨';
    }
  });
  byId('btn-dismiss-pending-pdf').addEventListener('click', () => {
    clearPendingPdf();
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
      openSearchBar(false);
    } else if (e.key === 'Escape' && searchBarEl.classList.contains('is-open')) {
      byId('btn-search-close').click();
    }
  });
}

async function bootstrap(): Promise<void> {
  bindEvents();
  const stateHelpers = createDocumentBridgeState();
  currentColorScheme = stateHelpers.detectInitialColorScheme();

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
          populateFontSelect(docFontsUsed);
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
    populateFontSelect(docFontsUsed);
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
  clearPendingPdf();
  if (encodeTimer) {
    clearTimeout(encodeTimer);
    encodeTimer = null;
  }
  fontLoadGeneration += 1;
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
