import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { EditorController, ToolbarState } from './editor-controller';
import { resetMeasureFontCache } from './engine';
import type { HostFontLoader } from './font-loader';
import type { OutlineSidebar } from './outline';
import type { PageViewport } from './renderer';
import type { SourceFormat, ZoomMode } from './types';
import { byId } from './utils';

export interface ToolbarOptions {
  scrollEl: HTMLElement;
  viewport: PageViewport;
  sidebar: OutlineSidebar;
  editor: EditorController;
  fontLoader: HostFontLoader;
  getDocument: () => HwpDocument | null;
  getStatusText: () => string;
  setStatusText: (text: string) => void;
  onToggleViewOnly: () => void;
  onToggleDarkPaper: () => void;
  onFontsChanged?: () => void;
}

export class ToolbarController {
  private readonly formatBarEl = byId<HTMLElement>('format-bar');
  private readonly badgeFormatEl = byId<HTMLElement>('badge-format');
  private readonly inputPageEl = byId<HTMLInputElement>('input-page');
  private readonly labelPageTotalEl = byId<HTMLElement>('label-page-total');
  private readonly selectZoomEl = byId<HTMLSelectElement>('select-zoom');
  private readonly btnToggleEditEl = byId<HTMLButtonElement>('btn-toggle-edit');
  private readonly btnDarkPaperEl = byId<HTMLButtonElement>('btn-dark-paper');
  private readonly menuExportEl = byId<HTMLElement>('menu-export');
  private readonly menuTableInsertEl = byId<HTMLElement>('menu-table-insert');
  private readonly groupTableEditEl = byId<HTMLElement>('group-table-edit');

  private readonly btnUndoEl = byId<HTMLButtonElement>('btn-undo');
  private readonly btnRedoEl = byId<HTMLButtonElement>('btn-redo');
  private readonly selectStyleEl = byId<HTMLSelectElement>('select-style');
  private readonly selectFontFamilyEl = byId<HTMLSelectElement>('select-font-family');
  private readonly selectFontSizeEl = byId<HTMLSelectElement>('select-font-size');
  private readonly btnBoldEl = byId<HTMLButtonElement>('btn-bold');
  private readonly btnItalicEl = byId<HTMLButtonElement>('btn-italic');
  private readonly btnUnderlineEl = byId<HTMLButtonElement>('btn-underline');
  private readonly btnStrikeEl = byId<HTMLButtonElement>('btn-strike');
  private readonly inputTextColorEl = byId<HTMLInputElement>('input-text-color');
  private readonly inputShadeColorEl = byId<HTMLInputElement>('input-shade-color');
  private readonly selectLineSpacingEl = byId<HTMLSelectElement>('select-line-spacing');
  private readonly statusCursorEl = byId<HTMLElement>('status-cursor');

  private readonly options: ToolbarOptions;
  private readonly ac = new AbortController();

  constructor(options: ToolbarOptions) {
    this.options = options;
    this.bindEvents();
  }

  setDocumentHeader(format: SourceFormat, pageCount: number): void {
    this.badgeFormatEl.textContent = format.toUpperCase();
    this.inputPageEl.max = String(Math.max(1, pageCount));
    this.labelPageTotalEl.textContent = `/ ${Math.max(1, pageCount)}`;
  }

  setCurrentPage(pageIndex: number): void {
    this.inputPageEl.value = String(pageIndex + 1);
  }

  setZoomValue(mode: ZoomMode): void {
    this.selectZoomEl.value = typeof mode === 'string' ? mode : String(mode);
  }

  setEditingMode(canEdit: boolean, disableToggle: boolean): void {
    this.formatBarEl.classList.toggle('is-hidden', !canEdit);
    this.btnToggleEditEl.classList.toggle('is-active', canEdit);
    this.btnToggleEditEl.textContent = canEdit ? '편집 모드' : '읽기 전용';
    this.btnToggleEditEl.disabled = disableToggle;
  }

  setDarkPaperActive(enabled: boolean): void {
    this.btnDarkPaperEl.classList.toggle('is-active', enabled);
  }

  syncState(state: ToolbarState): void {
    this.btnUndoEl.disabled = !state.canUndo || !state.editingEnabled;
    this.btnRedoEl.disabled = !state.canRedo || !state.editingEnabled;
    this.btnBoldEl.classList.toggle('is-active', Boolean(state.charProps.bold));
    this.btnItalicEl.classList.toggle('is-active', Boolean(state.charProps.italic));
    this.btnUnderlineEl.classList.toggle('is-active', Boolean(state.charProps.underline));
    this.btnStrikeEl.classList.toggle('is-active', Boolean(state.charProps.strikethrough));

    if (typeof state.charProps.fontSize === 'number' && state.charProps.fontSize > 0) {
      const pt = String(Math.round(state.charProps.fontSize / 100));
      if (Array.from(this.selectFontSizeEl.options).some((o) => o.value === pt)) {
        this.selectFontSizeEl.value = pt;
      }
    }
    if (state.charProps.textColor && /^#[0-9a-f]{6}$/i.test(state.charProps.textColor)) {
      this.inputTextColorEl.value = state.charProps.textColor;
    }
    if (state.charProps.shadeColor && /^#[0-9a-f]{6}$/i.test(state.charProps.shadeColor)) {
      this.inputShadeColorEl.value = state.charProps.shadeColor;
    }
    if (typeof state.paraProps.lineSpacing === 'number') {
      const ls = String(Math.round(state.paraProps.lineSpacing));
      if (Array.from(this.selectLineSpacingEl.options).some((o) => o.value === ls)) {
        this.selectLineSpacingEl.value = ls;
      }
    }
    const alignButtons = this.formatBarEl.querySelectorAll<HTMLButtonElement>('[data-align]');
    for (const btn of Array.from(alignButtons)) {
      btn.classList.toggle('is-active', btn.dataset.align === state.paraProps.alignment);
    }
    if (Array.from(this.selectStyleEl.options).some((o) => Number(o.value) === state.styleId)) {
      this.selectStyleEl.value = String(state.styleId);
    }
    if (state.charProps.fontFamily) {
      this.ensureFontOptionSelected(state.charProps.fontFamily);
    }
    this.groupTableEditEl.style.display = state.inTable ? 'inline-flex' : 'none';
    this.statusCursorEl.textContent = state.cursorLabel;
  }

  populateStyles(): void {
    this.selectStyleEl.replaceChildren();
    for (const st of this.options.editor.getStyleList()) {
      const opt = document.createElement('option');
      opt.value = String(st.id);
      opt.textContent = st.name || st.englishName || `스타일 ${st.id}`;
      this.selectStyleEl.appendChild(opt);
    }
    if (this.selectStyleEl.options.length > 0) {
      this.selectStyleEl.selectedIndex = 0;
    }
  }

  populateFonts(extraDocFonts: readonly string[] = []): void {
    const prevValue = this.selectFontFamilyEl.value;
    this.selectFontFamilyEl.replaceChildren();
    const seen = new Set<string>();
    const catalog = this.options.fontLoader.getCatalog();

    this.appendFontGroup('문서 사용 글꼴', [...extraDocFonts], seen);

    const hancomNames = catalog.families
      .filter((f) => f.source === 'hancom')
      .map((f) => f.name);
    const otherNames = catalog.families
      .filter((f) => f.source !== 'hancom')
      .map((f) => f.name);

    if (hancomNames.length > 0) {
      this.appendFontGroup('설치된 한컴오피스 글꼴', hancomNames, seen);
    } else {
      this.appendFontGroup(
        '기본 한글 글꼴',
        ['함초롬바탕', '함초롬돋움', '한컴바탕', '한컴돋움', '맑은 고딕'],
        seen
      );
    }
    this.appendFontGroup('사용자 · 시스템 글꼴', otherNames, seen);

    if (prevValue && Array.from(this.selectFontFamilyEl.options).some((o) => o.value === prevValue)) {
      this.selectFontFamilyEl.value = prevValue;
    }
  }

  dispose(): void {
    this.ac.abort();
  }

  private appendFontGroup(label: string, names: string[], seen: Set<string>): void {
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
    this.selectFontFamilyEl.appendChild(group);
  }

  private ensureFontOptionSelected(fontFamily: string): void {
    const trimmed = fontFamily.trim();
    if (!trimmed) return;
    const existing = Array.from(this.selectFontFamilyEl.options).find((o) => o.value === trimmed);
    if (existing) {
      this.selectFontFamilyEl.value = trimmed;
      return;
    }
    let docGroup = this.selectFontFamilyEl.querySelector<HTMLOptGroupElement>(
      'optgroup[label="문서 사용 글꼴"]'
    );
    if (!docGroup) {
      docGroup = document.createElement('optgroup');
      docGroup.label = '문서 사용 글꼴';
      this.selectFontFamilyEl.prepend(docGroup);
    }
    const opt = document.createElement('option');
    opt.value = trimmed;
    opt.textContent = trimmed;
    docGroup.appendChild(opt);
    this.selectFontFamilyEl.value = trimmed;
  }

  private bindEvents(): void {
    this.bindNavigationEvents();
    this.bindViewEvents();
    this.bindDropdownMenus();
    this.bindFormattingEvents();
    this.bindTableEvents();
  }

  /** Connect the sidebar and page navigation controls. */
  private bindNavigationEvents(): void {
    const { signal } = this.ac;
    const { sidebar, viewport } = this.options;

    byId('btn-sidebar').addEventListener(
      'click',
      () => sidebar.setVisible(!sidebar.isVisible()),
      { signal }
    );
    byId('btn-prev-page').addEventListener(
      'click',
      () => viewport.scrollToPage(viewport.getCurrentPage() - 1),
      { signal }
    );
    byId('btn-next-page').addEventListener(
      'click',
      () => viewport.scrollToPage(viewport.getCurrentPage() + 1),
      { signal }
    );
    this.inputPageEl.addEventListener(
      'change',
      () => {
        const target = Math.max(1, Number(this.inputPageEl.value || 1)) - 1;
        viewport.scrollToPage(target);
      },
      { signal }
    );
  }

  /** Handle zoom and viewing mode changes. */
  private bindViewEvents(): void {
    const { signal } = this.ac;
    const { viewport, scrollEl } = this.options;
    this.selectZoomEl.addEventListener(
      'change',
      () => {
        const val = this.selectZoomEl.value;
        const mode: ZoomMode = val === 'fit-width' || val === 'fit-page' ? val : Number(val);
        viewport.setZoom(mode);
      },
      { signal }
    );
    byId('btn-zoom-out').addEventListener(
      'click',
      () => viewport.setZoom(Math.max(0.4, Number((viewport.getZoomScale() - 0.15).toFixed(2)))),
      { signal }
    );
    byId('btn-zoom-in').addEventListener(
      'click',
      () => viewport.setZoom(Math.min(3.0, Number((viewport.getZoomScale() + 0.15).toFixed(2)))),
      { signal }
    );
    scrollEl.addEventListener(
      'wheel',
      (event) => {
        if (event.metaKey || event.ctrlKey) {
          event.preventDefault();
          const delta = event.deltaY < 0 ? 0.1 : -0.1;
          viewport.setZoom(
            Math.max(0.4, Math.min(3.0, Number((viewport.getZoomScale() + delta).toFixed(2))))
          );
        }
      },
      { passive: false, signal }
    );

    this.btnToggleEditEl.addEventListener('click', () => this.options.onToggleViewOnly(), {
      signal
    });
    this.btnDarkPaperEl.addEventListener('click', () => this.options.onToggleDarkPaper(), {
      signal
    });
  }

  /** Keep one dropdown open until another is chosen or the user clicks outside. */
  private bindDropdownMenus(): void {
    const { signal } = this.ac;
    const menus = [
      [byId('btn-export-menu'), this.menuExportEl],
      [byId('btn-table-menu'), this.menuTableInsertEl]
    ] as const;
    const closeMenus = () => {
      for (const [, menu] of menus) menu.classList.remove('is-open');
    };
    for (const [button, menu] of menus) {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const open = !menu.classList.contains('is-open');
        closeMenus();
        menu.classList.toggle('is-open', open);
      }, { signal });
    }
    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Element && event.target.closest('.hwp-menu-wrap'))) closeMenus();
    }, { signal });
  }

  /** Connect text and paragraph formatting controls. */
  private bindFormattingEvents(): void {
    const { signal } = this.ac;
    const { editor } = this.options;
    this.btnUndoEl.addEventListener('click', () => editor.undo(), { signal });
    this.btnRedoEl.addEventListener('click', () => editor.redo(), { signal });
    this.btnBoldEl.addEventListener('click', () => this.toggleBold(), { signal });
    this.btnItalicEl.addEventListener('click', () => editor.toggleCharFlag('italic'), { signal });
    this.btnUnderlineEl.addEventListener('click', () => editor.toggleCharFlag('underline'), {
      signal
    });
    this.btnStrikeEl.addEventListener('click', () => editor.toggleCharFlag('strikethrough'), {
      signal
    });

    this.selectStyleEl.addEventListener(
      'change',
      () => editor.applyStyle(Number(this.selectStyleEl.value)),
      { signal }
    );
    this.selectFontFamilyEl.addEventListener('change', () => this.applySelectedFont(), { signal });
    this.selectFontSizeEl.addEventListener(
      'change',
      () =>
        editor.applyCharFormat({
          fontSize: Math.round(Number(this.selectFontSizeEl.value) * 100)
        }),
      { signal }
    );
    this.inputTextColorEl.addEventListener(
      'change',
      () => editor.applyCharFormat({ textColor: this.inputTextColorEl.value }),
      { signal }
    );
    this.inputShadeColorEl.addEventListener(
      'change',
      () => editor.applyCharFormat({ shadeColor: this.inputShadeColorEl.value }),
      { signal }
    );
    this.selectLineSpacingEl.addEventListener(
      'change',
      () => editor.setLineSpacing(Number(this.selectLineSpacingEl.value)),
      { signal }
    );
    for (const btn of Array.from(this.formatBarEl.querySelectorAll<HTMLButtonElement>('[data-align]'))) {
      btn.addEventListener(
        'click',
        () => {
          const align = btn.dataset.align as 'left' | 'center' | 'right' | 'justify' | undefined;
          if (align) editor.setAlignment(align);
        },
        { signal }
      );
    }
  }

  /** Load secondary weights when enabling bold so page measurements stay current. */
  private async toggleBold(): Promise<void> {
    const { editor, fontLoader, viewport } = this.options;
    const targetDoc = this.options.getDocument();
    editor.toggleCharFlag('bold');
    const font = this.selectFontFamilyEl.value;
    if (!targetDoc || !font || !this.btnBoldEl.classList.contains('is-active')) return;
    const loaded = await fontLoader.ensureSecondaryWeightsLoaded(font);
    if (!loaded || this.ac.signal.aborted || targetDoc === null || this.options.getDocument() !== targetDoc) {
      return;
    }
    if (this.options.onFontsChanged) {
      this.options.onFontsChanged();
    } else {
      resetMeasureFontCache();
      viewport.syncDocumentPages(targetDoc, 0);
    }
  }

  /** Apply the chosen family synchronously, then load its primary font face asynchronously. */
  private async applySelectedFont(): Promise<void> {
    const { editor, fontLoader } = this.options;
    const fontName = this.selectFontFamilyEl.value;
    if (!fontName) return;
    const targetDoc = this.options.getDocument();
    editor.applyFontFamily(fontName);
    if (targetDoc === null) return;
    const prevStatus = this.options.getStatusText();
    const loadingText = `${fontName} 글꼴 적용 중...`;
    this.options.setStatusText(loadingText);
    try {
      const loaded = await fontLoader.ensureFamilyLoaded(fontName, { primaryOnly: true });
      if (!this.ac.signal.aborted && targetDoc !== null && this.options.getDocument() === targetDoc) {
        if (loaded) resetMeasureFontCache();
        this.options.onFontsChanged?.();
      }
    } finally {
      if (!this.ac.signal.aborted && this.options.getStatusText() === loadingText) {
        this.options.setStatusText(prevStatus || '저장됨');
      }
    }
  }

  /** Connect table insertion and row and column editing controls. */
  private bindTableEvents(): void {
    const { signal } = this.ac;
    const { editor } = this.options;
    byId('btn-table-create').addEventListener(
      'click',
      () => {
        const rows = Number(byId<HTMLInputElement>('input-table-rows').value || 3);
        const cols = Number(byId<HTMLInputElement>('input-table-cols').value || 3);
        this.menuTableInsertEl.classList.remove('is-open');
        editor.insertTable(rows, cols);
      },
      { signal }
    );
    byId('btn-row-add').addEventListener('click', () => editor.insertTableRow(true), { signal });
    byId('btn-row-del').addEventListener('click', () => editor.deleteTableRow(), { signal });
    byId('btn-col-add').addEventListener('click', () => editor.insertTableCol(true), { signal });
    byId('btn-col-del').addEventListener('click', () => editor.deleteTableCol(), { signal });
  }
}
