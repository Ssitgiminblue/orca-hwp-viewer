import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { parseJsonSafe } from './engine';
import type { BookmarkItem, OutlineItem } from './types';

export type SidebarTab = 'outline' | 'bookmarks' | 'pages';

const OUTLINE_STYLE_RE = /(?:개요|Outline)\s*([1-7])/i;

function extractOutlineItems(doc: HwpDocument): OutlineItem[] {
  const nav = parseJsonSafe<{ outline?: OutlineItem[] }>(doc.getOutlineNavigation(), {});
  if (Array.isArray(nav?.outline) && nav.outline.length > 0) {
    return nav.outline;
  }

  // Fallback: scan paragraphs styled with Outline 1~7
  const fallback: OutlineItem[] = [];
  const sectionCount = doc.getSectionCount();
  for (let s = 0; s < sectionCount; s++) {
    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      let styleName = '';
      try {
        const styleObj = parseJsonSafe<{ name?: string }>(doc.getStyleAt(s, p), {});
        styleName = styleObj.name ?? '';
      } catch {
        continue;
      }
      const match = OUTLINE_STYLE_RE.exec(styleName);
      if (!match) {
        continue;
      }
      const len = doc.getParagraphLength(s, p);
      if (len <= 0) {
        continue;
      }
      const title = doc.getTextRange(s, p, 0, len).trim();
      if (!title) {
        continue;
      }
      const posRes = parseJsonSafe<{ ok?: boolean; page?: number }>(doc.getPageOfPosition(s, p), {});
      const oneBasedPage = typeof posRes?.page === 'number' ? posRes.page + 1 : 1;
      fallback.push({
        level: Number(match[1]),
        number: '',
        title,
        page: oneBasedPage,
        section: s,
        paragraph: p
      });
    }
  }
  return fallback;
}

function extractBookmarks(doc: HwpDocument): BookmarkItem[] {
  const raw = doc.getBookmarks();
  const parsed = parseJsonSafe<unknown>(raw, []);
  if (Array.isArray(parsed)) {
    return parsed as BookmarkItem[];
  }
  if (parsed && typeof parsed === 'object' && 'bookmarks' in parsed) {
    const list = (parsed as { bookmarks?: unknown }).bookmarks;
    return Array.isArray(list) ? (list as BookmarkItem[]) : [];
  }
  return [];
}

export class OutlineSidebar {
  private readonly rootEl: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly tabButtons: NodeListOf<HTMLButtonElement>;
  private activeTab: SidebarTab = 'outline';
  private currentPage = 0;
  private doc: HwpDocument | null = null;
  private onJumpToPage: (pageIndex: number, section?: number, paragraph?: number) => void;

  constructor(
    rootEl: HTMLElement,
    onJumpToPage: (pageIndex: number, section?: number, paragraph?: number) => void
  ) {
    this.rootEl = rootEl;
    this.onJumpToPage = onJumpToPage;
    this.listEl = rootEl.querySelector('.hwp-sidebar-list') as HTMLElement;
    this.tabButtons = rootEl.querySelectorAll<HTMLButtonElement>('[data-sidebar-tab]');

    for (const btn of Array.from(this.tabButtons)) {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.sidebarTab as SidebarTab | undefined;
        if (tab) {
          this.setTab(tab);
        }
      });
    }
  }

  setVisible(visible: boolean): void {
    this.rootEl.classList.toggle('is-open', visible);
  }

  isVisible(): boolean {
    return this.rootEl.classList.contains('is-open');
  }

  setTab(tab: SidebarTab): void {
    this.activeTab = tab;
    for (const btn of Array.from(this.tabButtons)) {
      btn.classList.toggle('is-active', btn.dataset.sidebarTab === tab);
    }
    this.render();
  }

  setDocument(doc: HwpDocument | null): void {
    this.doc = doc;
    this.render();
  }

  setCurrentPage(pageIndex: number): void {
    this.currentPage = pageIndex;
    if (this.activeTab === 'pages') {
      const items = this.listEl.querySelectorAll<HTMLElement>('[data-page-item]');
      for (const item of Array.from(items)) {
        item.classList.toggle('is-current', Number(item.dataset.pageItem) === pageIndex);
      }
    }
  }

  render(): void {
    this.listEl.replaceChildren();
    const doc = this.doc;
    if (!doc) {
      this.renderEmpty('불러온 문서가 없습니다.');
      return;
    }

    if (this.activeTab === 'outline') {
      const items = extractOutlineItems(doc);
      if (items.length === 0) {
        this.renderEmpty('개요 목차가 없는 문서입니다.');
        return;
      }
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hwp-sidebar-item';
        btn.style.paddingLeft = `${10 + Math.max(0, item.level - 1) * 14}px`;

        const label = document.createElement('span');
        label.className = 'hwp-sidebar-item-title';
        label.textContent = item.number ? `${item.number} ${item.title}` : item.title;

        const page = document.createElement('span');
        page.className = 'hwp-sidebar-item-meta';
        page.textContent = `${item.page}쪽`;

        btn.append(label, page);
        btn.addEventListener('click', () => {
          // getOutlineNavigation().page is 1-based
          this.onJumpToPage(Math.max(0, item.page - 1), item.section, item.paragraph);
        });
        this.listEl.appendChild(btn);
      }
      return;
    }

    if (this.activeTab === 'bookmarks') {
      const items = extractBookmarks(doc);
      if (items.length === 0) {
        this.renderEmpty('책갈피가 없습니다.');
        return;
      }
      for (const bm of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hwp-sidebar-item';

        const label = document.createElement('span');
        label.className = 'hwp-sidebar-item-title';
        label.textContent = bm.name || '(이름 없는 책갈피)';

        let pageZero = 0;
        if (typeof bm.section === 'number' && typeof bm.paragraph === 'number') {
          const pRes = parseJsonSafe<{ ok?: boolean; page?: number }>(
            doc.getPageOfPosition(bm.section, bm.paragraph),
            {}
          );
          if (typeof pRes?.page === 'number') {
            pageZero = pRes.page;
          }
        } else if (typeof bm.page === 'number') {
          pageZero = Math.max(0, bm.page - 1);
        }

        const page = document.createElement('span');
        page.className = 'hwp-sidebar-item-meta';
        page.textContent = `${pageZero + 1}쪽`;

        btn.append(label, page);
        btn.addEventListener('click', () => {
          this.onJumpToPage(pageZero, bm.section, bm.paragraph);
        });
        this.listEl.appendChild(btn);
      }
      return;
    }

    const total = Math.max(0, doc.pageCount());
    for (let i = 0; i < total; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hwp-sidebar-item';
      btn.dataset.pageItem = String(i);
      if (i === this.currentPage) {
        btn.classList.add('is-current');
      }
      const label = document.createElement('span');
      label.className = 'hwp-sidebar-item-title';
      label.textContent = `${i + 1} 페이지`;
      btn.appendChild(label);
      btn.addEventListener('click', () => this.onJumpToPage(i));
      this.listEl.appendChild(btn);
    }
  }

  private renderEmpty(message: string): void {
    const empty = document.createElement('div');
    empty.className = 'hwp-sidebar-empty';
    empty.textContent = message;
    this.listEl.appendChild(empty);
  }
}
