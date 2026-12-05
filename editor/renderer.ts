import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { parseJsonSafe } from './engine';
import { isSafeExternalUrl } from './sanitize';
import type { CursorRect, HitTestResponse, PageInfo, SelectionRect, ZoomMode } from './types';

interface PageSlot {
  pageIndex: number;
  info: PageInfo;
  slotEl: HTMLElement;
  scaleEl: HTMLElement;
  canvasEl: HTMLCanvasElement;
  errorEl: HTMLElement;
  overlayEl: HTMLElement;
  rendered: boolean;
  renderedScale: number;
}

const MAX_RENDERED_PAGES = 8;
const PREFETCH_RADIUS = 1;
const MAX_CANVAS_SCALE = 3;

export class PageViewport {
  private readonly scrollEl: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private slots: PageSlot[] = [];
  private lruOrder: number[] = [];
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private doc: HwpDocument | null = null;
  private zoomMode: ZoomMode = 'fit-width';
  private zoomScale = 1;
  private zoomRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  private currentPage = 0;
  private darkPaper = false;
  private caretOverlay: CursorRect | null = null;
  private selectionOverlays: SelectionRect[] = [];
  private searchOverlays: SelectionRect[] = [];
  private activeSearchPage = -1;
  private onPageChange?: (pageIndex: number) => void;
  private onZoomChange?: (scale: number, mode: ZoomMode) => void;
  private onExternalLinkClick?: (url: string) => void;

  constructor(
    scrollEl: HTMLElement,
    pagesEl: HTMLElement,
    callbacks?: {
      onPageChange?: (pageIndex: number) => void;
      onZoomChange?: (scale: number, mode: ZoomMode) => void;
      onExternalLinkClick?: (url: string) => void;
    }
  ) {
    this.scrollEl = scrollEl;
    this.pagesEl = pagesEl;
    this.onPageChange = callbacks?.onPageChange;
    this.onZoomChange = callbacks?.onZoomChange;
    this.onExternalLinkClick = callbacks?.onExternalLinkClick;

    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.pagesEl.addEventListener('click', this.handleLinkClick);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (typeof this.zoomMode === 'string') {
          this.recomputeZoom();
        }
      });
      this.resizeObserver.observe(this.scrollEl);
    }
  }

  getZoomMode(): ZoomMode {
    return this.zoomMode;
  }

  getZoomScale(): number {
    return this.zoomScale;
  }

  getCurrentPage(): number {
    return this.currentPage;
  }

  getPageCount(): number {
    return this.slots.length;
  }

  setDarkPaper(enabled: boolean): void {
    this.darkPaper = enabled;
    this.pagesEl.classList.toggle('hwp-dark-paper', enabled);
  }

  setZoom(mode: ZoomMode): void {
    this.zoomMode = mode;
    this.recomputeZoom();
  }

  mountDocument(doc: HwpDocument, preserveScroll = false): void {
    const prevTop = this.scrollEl.scrollTop;
    const prevLeft = this.scrollEl.scrollLeft;

    this.doc = doc;
    this.clearSlots();

    const count = Math.max(0, doc.pageCount());
    for (let i = 0; i < count; i++) {
      const info = this.readPageInfo(doc, i);
      this.slots.push(this.createSlot(i, info));
    }

    this.recomputeZoom();
    this.setupObserver();

    if (preserveScroll) {
      this.scrollEl.scrollTop = prevTop;
      this.scrollEl.scrollLeft = prevLeft;
    } else {
      this.currentPage = 0;
      this.scrollEl.scrollTop = 0;
    }

    this.renderVisibleAndAdjacent();
    this.updateCurrentPageFromScroll();
  }

  syncDocumentPages(doc: HwpDocument, dirtyFromPage = 0): void {
    this.doc = doc;
    const nextCount = Math.max(0, doc.pageCount());
    const oldCount = this.slots.length;

    if (nextCount !== oldCount) {
      const prevTop = this.scrollEl.scrollTop;
      this.mountDocument(doc, true);
      this.scrollEl.scrollTop = prevTop;
      return;
    }

    for (let i = Math.max(0, dirtyFromPage); i < this.slots.length; i++) {
      const slot = this.slots[i];
      const nextInfo = this.readPageInfo(doc, i);
      slot.info = nextInfo;
      slot.rendered = false;
      slot.renderedScale = 0;
      this.applySlotScale(slot);
    }

    if (this.lruOrder.length > MAX_RENDERED_PAGES) {
      this.lruOrder = this.lruOrder.filter((idx) => {
        if (Math.abs(idx - this.currentPage) <= PREFETCH_RADIUS) {
          return true;
        }
        const slot = this.slots[idx];
        if (slot) {
          this.evictSlot(slot);
        }
        return false;
      });
    }

    this.renderVisibleAndAdjacent();
    this.redrawOverlays();
  }

  scrollToPage(pageIndex: number): void {
    const clamped = Math.max(0, Math.min(this.slots.length - 1, pageIndex));
    const slot = this.slots[clamped];
    if (!slot) {
      return;
    }
    this.ensurePageRendered(clamped);
    slot.slotEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    this.currentPage = clamped;
    this.onPageChange?.(clamped);
  }

  scrollToPageRect(rect: CursorRect): void {
    const slot = this.slots[rect.pageIndex];
    if (!slot) {
      return;
    }
    this.ensurePageRendered(rect.pageIndex);
    const slotTop = slot.slotEl.offsetTop;
    const targetTop = slotTop + rect.y * this.zoomScale;
    const targetBottom = targetTop + Math.max(16, rect.height * this.zoomScale);
    const viewTop = this.scrollEl.scrollTop;
    const viewBottom = viewTop + this.scrollEl.clientHeight;
    const margin = 48;

    if (targetTop < viewTop + margin) {
      this.scrollEl.scrollTop = Math.max(0, targetTop - margin);
    } else if (targetBottom > viewBottom - margin) {
      this.scrollEl.scrollTop = Math.max(0, targetBottom - this.scrollEl.clientHeight + margin);
    }
  }

  setOverlays(options: {
    caret?: CursorRect | null;
    selections?: SelectionRect[];
    searchMatches?: SelectionRect[];
    activeSearchPage?: number;
  }): void {
    if ('caret' in options) {
      this.caretOverlay = options.caret ?? null;
    }
    if ('selections' in options) {
      this.selectionOverlays = options.selections ?? [];
    }
    if ('searchMatches' in options) {
      this.searchOverlays = options.searchMatches ?? [];
    }
    if ('activeSearchPage' in options) {
      this.activeSearchPage = options.activeSearchPage ?? -1;
    }
    this.redrawOverlays();
  }

  getCaretViewportRect(rect: CursorRect): { left: number; top: number; height: number } | null {
    const slot = this.slots[rect.pageIndex];
    if (!slot) {
      return null;
    }
    const box = slot.scaleEl.getBoundingClientRect();
    return {
      left: box.left + rect.x * this.zoomScale,
      top: box.top + rect.y * this.zoomScale,
      height: Math.max(12, rect.height * this.zoomScale)
    };
  }

  clientPointToPageCoords(
    clientX: number,
    clientY: number
  ): { pageIndex: number; x: number; y: number } | null {
    if (this.slots.length === 0) {
      return null;
    }
    let bestSlot: PageSlot | null = null;
    let bestDist = Number.POSITIVE_INFINITY;

    for (const slot of this.slots) {
      const box = slot.scaleEl.getBoundingClientRect();
      if (
        clientX >= box.left &&
        clientX <= box.right &&
        clientY >= box.top &&
        clientY <= box.bottom
      ) {
        bestSlot = slot;
        break;
      }
      const dx = clientX < box.left ? box.left - clientX : clientX > box.right ? clientX - box.right : 0;
      const dy = clientY < box.top ? box.top - clientY : clientY > box.bottom ? clientY - box.bottom : 0;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        bestSlot = slot;
      }
    }

    if (!bestSlot) {
      return null;
    }
    const box = bestSlot.scaleEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(bestSlot.info.width, (clientX - box.left) / this.zoomScale));
    const y = Math.max(0, Math.min(bestSlot.info.height, (clientY - box.top) / this.zoomScale));
    return { pageIndex: bestSlot.pageIndex, x, y };
  }

  dispose(): void {
    if (this.zoomRedrawTimer) {
      clearTimeout(this.zoomRedrawTimer);
      this.zoomRedrawTimer = null;
    }
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.pagesEl.removeEventListener('click', this.handleLinkClick);
    this.observer?.disconnect();
    this.resizeObserver?.disconnect();
    this.clearSlots();
    this.doc = null;
  }

  private readPageInfo(doc: HwpDocument, pageIndex: number): PageInfo {
    const raw = doc.getPageInfo(pageIndex);
    return parseJsonSafe<PageInfo>(raw, {
      pageIndex,
      width: 793.7,
      height: 1122.5,
      sectionIndex: 0,
      marginLeft: 113.4,
      marginRight: 113.4,
      marginTop: 75.6,
      marginBottom: 56.7
    });
  }

  private createSlot(pageIndex: number, info: PageInfo): PageSlot {
    const slotEl = document.createElement('div');
    slotEl.className = 'hwp-page-slot';
    slotEl.dataset.page = String(pageIndex);

    const canvasEl = document.createElement('canvas');
    canvasEl.className = 'hwp-page-canvas';

    const errorEl = document.createElement('div');
    errorEl.className = 'hwp-page-error';

    const scaleEl = document.createElement('div');
    scaleEl.className = 'hwp-page-scale';

    const overlayEl = document.createElement('div');
    overlayEl.className = 'hwp-page-overlay';

    const badgeEl = document.createElement('div');
    badgeEl.className = 'hwp-page-number-badge';
    badgeEl.textContent = `${pageIndex + 1}`;

    scaleEl.append(overlayEl);
    slotEl.append(canvasEl, errorEl, scaleEl, badgeEl);
    this.pagesEl.appendChild(slotEl);

    const slot: PageSlot = {
      pageIndex,
      info,
      slotEl,
      scaleEl,
      canvasEl,
      errorEl,
      overlayEl,
      rendered: false,
      renderedScale: 0
    };
    this.applySlotScale(slot);
    return slot;
  }

  private applySlotScale(slot: PageSlot): void {
    const scaledWidth = Math.max(100, Math.round(slot.info.width * this.zoomScale));
    const scaledHeight = Math.max(100, Math.round(slot.info.height * this.zoomScale));
    slot.slotEl.style.width = `${scaledWidth}px`;
    slot.slotEl.style.height = `${scaledHeight}px`;
    slot.scaleEl.style.width = `${slot.info.width}px`;
    slot.scaleEl.style.height = `${slot.info.height}px`;
    slot.scaleEl.style.transform = `scale(${this.zoomScale})`;
  }

  private recomputeZoom(): void {
    const first = this.slots[0]?.info;
    const baseW = first?.width ?? 793.7;
    const baseH = first?.height ?? 1122.5;
    const availW = Math.max(240, this.scrollEl.clientWidth - 48);
    const availH = Math.max(240, this.scrollEl.clientHeight - 40);

    let next = 1;
    if (this.zoomMode === 'fit-width') {
      next = availW / baseW;
    } else if (this.zoomMode === 'fit-page') {
      next = Math.min(availW / baseW, availH / baseH);
    } else {
      next = this.zoomMode;
    }

    this.zoomScale = Math.max(0.4, Math.min(3.0, Number(next.toFixed(3))));
    for (const slot of this.slots) {
      this.applySlotScale(slot);
    }
    this.onZoomChange?.(this.zoomScale, this.zoomMode);

    if (this.zoomRedrawTimer) {
      clearTimeout(this.zoomRedrawTimer);
    }
    this.zoomRedrawTimer = setTimeout(() => {
      this.zoomRedrawTimer = null;
      this.renderVisibleAndAdjacent();
    }, 120);
  }

  private setupObserver(): void {
    this.observer?.disconnect();
    if (typeof IntersectionObserver === 'undefined') {
      return;
    }
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }
          const idx = Number((entry.target as HTMLElement).dataset.page ?? -1);
          if (idx >= 0) {
            this.renderWithPrefetch(idx);
          }
        }
      },
      {
        root: this.scrollEl,
        rootMargin: '350px 0px'
      }
    );
    for (const slot of this.slots) {
      this.observer.observe(slot.slotEl);
    }
  }

  private getTargetCanvasScale(): number {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    return Math.min(MAX_CANVAS_SCALE, Math.max(1, Number((this.zoomScale * dpr).toFixed(2))));
  }

  private renderVisibleAndAdjacent(): void {
    const center = this.currentPage;
    this.renderWithPrefetch(center);
  }

  private renderWithPrefetch(centerPage: number): void {
    const start = Math.max(0, centerPage - PREFETCH_RADIUS);
    const end = Math.min(this.slots.length - 1, centerPage + PREFETCH_RADIUS);
    for (let i = start; i <= end; i++) {
      this.ensurePageRendered(i);
    }
  }

  private ensurePageRendered(pageIndex: number): void {
    const doc = this.doc;
    const slot = this.slots[pageIndex];
    if (!doc || !slot) {
      return;
    }
    const targetScale = this.getTargetCanvasScale();
    if (!slot.rendered || Math.abs(slot.renderedScale - targetScale) > 0.08) {
      try {
        slot.errorEl.classList.remove('is-visible');
        slot.errorEl.textContent = '';
        doc.renderPageToCanvas(pageIndex, slot.canvasEl, targetScale);
        slot.rendered = true;
        slot.renderedScale = targetScale;
      } catch (error) {
        slot.canvasEl.width = 0;
        slot.canvasEl.height = 0;
        slot.errorEl.textContent = `페이지 ${pageIndex + 1} 렌더링 오류: ${
          error instanceof Error ? error.message : String(error)
        }`;
        slot.errorEl.classList.add('is-visible');
        slot.rendered = true;
        slot.renderedScale = 0;
      }
    }
    this.touchLru(pageIndex);
  }

  private evictSlot(slot: PageSlot): void {
    slot.canvasEl.width = 0;
    slot.canvasEl.height = 0;
    slot.rendered = false;
    slot.renderedScale = 0;
  }

  private touchLru(pageIndex: number): void {
    this.lruOrder = this.lruOrder.filter((idx) => idx !== pageIndex);
    this.lruOrder.push(pageIndex);
    while (this.lruOrder.length > MAX_RENDERED_PAGES) {
      const evictIdx = this.lruOrder.findIndex(
        (candidate) =>
          Math.abs(candidate - this.currentPage) > PREFETCH_RADIUS &&
          this.caretOverlay?.pageIndex !== candidate
      );
      if (evictIdx === -1) {
        break;
      }
      const [candidate] = this.lruOrder.splice(evictIdx, 1);
      const slot = candidate !== undefined ? this.slots[candidate] : undefined;
      if (slot) {
        this.evictSlot(slot);
      }
    }
  }

  private redrawOverlays(): void {
    for (const slot of this.slots) {
      slot.overlayEl.innerHTML = '';
    }

    for (const rect of this.searchOverlays) {
      const slot = this.slots[rect.pageIndex];
      if (!slot) continue;
      const el = document.createElement('div');
      el.className =
        rect.pageIndex === this.activeSearchPage
          ? 'hwp-search-rect hwp-search-rect-active'
          : 'hwp-search-rect';
      el.style.left = `${rect.x}px`;
      el.style.top = `${rect.y}px`;
      el.style.width = `${Math.max(2, rect.width)}px`;
      el.style.height = `${Math.max(4, rect.height)}px`;
      slot.overlayEl.appendChild(el);
    }

    for (const rect of this.selectionOverlays) {
      const slot = this.slots[rect.pageIndex];
      if (!slot) continue;
      const el = document.createElement('div');
      el.className = 'hwp-selection-rect';
      el.style.left = `${rect.x}px`;
      el.style.top = `${rect.y}px`;
      el.style.width = `${Math.max(2, rect.width)}px`;
      el.style.height = `${Math.max(4, rect.height)}px`;
      slot.overlayEl.appendChild(el);
    }

    if (this.caretOverlay) {
      const slot = this.slots[this.caretOverlay.pageIndex];
      if (slot) {
        const caretEl = document.createElement('div');
        caretEl.className = 'hwp-caret';
        caretEl.style.left = `${this.caretOverlay.x}px`;
        caretEl.style.top = `${this.caretOverlay.y}px`;
        caretEl.style.height = `${Math.max(12, this.caretOverlay.height)}px`;
        slot.overlayEl.appendChild(caretEl);
      }
    }
  }

  private handleScroll = (): void => {
    this.updateCurrentPageFromScroll();
  };

  private updateCurrentPageFromScroll(): void {
    if (this.slots.length === 0) {
      return;
    }
    const viewMid = this.scrollEl.scrollTop + this.scrollEl.clientHeight * 0.35;
    let closest = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      const top = slot.slotEl.offsetTop;
      const bottom = top + slot.slotEl.offsetHeight;
      if (viewMid >= top && viewMid <= bottom) {
        closest = slot.pageIndex;
        break;
      }
      const dist = Math.min(Math.abs(viewMid - top), Math.abs(viewMid - bottom));
      if (dist < bestDist) {
        bestDist = dist;
        closest = slot.pageIndex;
      }
    }
    if (closest !== this.currentPage) {
      this.currentPage = closest;
      this.onPageChange?.(closest);
    }
  }

  private handleLinkClick = (event: MouseEvent): void => {
    if (!(event.metaKey || event.ctrlKey) || !this.doc) {
      return;
    }
    const coords = this.clientPointToPageCoords(event.clientX, event.clientY);
    if (!coords) {
      return;
    }
    try {
      const rawHit = this.doc.hitTest(coords.pageIndex, coords.x, coords.y);
      const hit = parseJsonSafe<HitTestResponse | null>(rawHit, null);
      if (!hit) {
        return;
      }
      const target = {
        section: Number(hit.sectionIndex ?? 0),
        para: Number(hit.cellParaIndex ?? hit.paragraphIndex ?? 0),
        charOffset: Number(hit.charOffset ?? 0),
        cellPath: Array.isArray(hit.cellPath) ? hit.cellPath : []
      };
      const rawCtx = this.doc.getHyperlinkContext(JSON.stringify(target));
      const ctx = parseJsonSafe<{
        links?: Array<{ start?: number; end?: number; uri?: string; url?: string }>;
      } | null>(rawCtx, null);
      const links = ctx?.links;
      if (!Array.isArray(links) || links.length === 0) {
        return;
      }
      const match =
        links.find(
          (l) =>
            typeof l.start === 'number' &&
            typeof l.end === 'number' &&
            target.charOffset >= l.start &&
            target.charOffset <= l.end
        ) ?? links[0];
      const externalUrl = (match?.uri ?? match?.url ?? '').trim();
      if (!externalUrl || externalUrl.startsWith('#')) {
        return;
      }
      if (isSafeExternalUrl(externalUrl)) {
        event.preventDefault();
        this.onExternalLinkClick?.(externalUrl);
      }
    } catch {
      // Ignore hit-test / hyperlink inspection failures outside text runs
    }
  };

  private clearSlots(): void {
    if (this.zoomRedrawTimer) {
      clearTimeout(this.zoomRedrawTimer);
      this.zoomRedrawTimer = null;
    }
    this.observer?.disconnect();
    for (const slot of this.slots) {
      this.evictSlot(slot);
    }
    this.slots = [];
    this.lruOrder = [];
    this.pagesEl.innerHTML = '';
  }
}
