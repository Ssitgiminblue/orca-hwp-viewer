import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { PageViewport } from './renderer';
import {
  findAllMatches,
  getMatchHighlightRects,
  getMatchPageIndex,
  replaceAllMatches,
  replaceMatchAt
} from './search';
import type { SearchMatch } from './types';
import { byId } from './utils';

export interface SearchBarOptions {
  viewport: PageViewport;
  getDocument: () => HwpDocument | null;
  canEdit: () => boolean;
  runDocumentMutation: (mutate: (doc: HwpDocument) => boolean) => boolean;
  onDocumentMutated: () => void;
}

export class SearchBarController {
  private readonly searchBarEl = byId<HTMLElement>('search-bar');
  private readonly replaceGroupEl = byId<HTMLElement>('replace-group');
  private readonly inputQueryEl = byId<HTMLInputElement>('input-search-query');
  private readonly chkCaseEl = byId<HTMLInputElement>('chk-search-case');
  private readonly labelCountEl = byId<HTMLElement>('label-search-count');
  private readonly inputReplaceEl = byId<HTMLInputElement>('input-replace-text');

  private readonly options: SearchBarOptions;
  private readonly ac = new AbortController();

  private matches: SearchMatch[] = [];
  private activeIdx = -1;

  constructor(options: SearchBarOptions) {
    this.options = options;
    this.bindEvents();
  }

  open(withReplace: boolean): void {
    this.searchBarEl.classList.add('is-open');
    this.replaceGroupEl.classList.toggle('is-open', withReplace);
    if (this.inputQueryEl.value) {
      this.runSearch(false, false);
    }
    this.inputQueryEl.focus();
    this.inputQueryEl.select();
  }

  close(): void {
    this.searchBarEl.classList.remove('is-open');
    this.options.viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
  }

  isOpen(): boolean {
    return this.searchBarEl.classList.contains('is-open');
  }

  onDocumentChanged(): void {
    if (this.isOpen() && this.inputQueryEl.value) {
      this.runSearch(false, false);
    } else {
      this.clearMatches();
      this.options.viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
    }
  }

  clearMatches(): void {
    this.matches = [];
    this.activeIdx = -1;
    this.labelCountEl.textContent = '0 / 0';
  }

  dispose(): void {
    this.ac.abort();
    this.clearMatches();
  }

  private runSearch(jumpToFirst = true, scroll = true): void {
    const doc = this.options.getDocument();
    if (!doc) return;
    const query = this.inputQueryEl.value;
    this.matches = findAllMatches(doc, query, this.chkCaseEl.checked);
    if (this.matches.length === 0) {
      this.clearMatches();
      this.options.viewport.setOverlays({ searchMatches: [], activeSearchPage: -1 });
      return;
    }

    if (jumpToFirst || this.activeIdx >= this.matches.length || this.activeIdx < 0) {
      this.activeIdx = 0;
    }
    this.focusActiveMatch(scroll);
  }

  private focusActiveMatch(scroll = true): void {
    const doc = this.options.getDocument();
    if (!doc || this.activeIdx < 0 || this.activeIdx >= this.matches.length) {
      return;
    }
    const match = this.matches[this.activeIdx];
    const pageIdx = getMatchPageIndex(doc, match);
    this.labelCountEl.textContent = `${this.activeIdx + 1} / ${this.matches.length}`;
    const rects = getMatchHighlightRects(doc, match);
    this.options.viewport.setOverlays({ searchMatches: rects, activeSearchPage: pageIdx });
    if (scroll) {
      this.options.viewport.scrollToPage(pageIdx);
    }
  }

  private stepMatch(delta: 1 | -1): void {
    if (this.matches.length === 0) {
      this.runSearch(true);
      return;
    }
    this.activeIdx = (this.activeIdx + delta + this.matches.length) % this.matches.length;
    this.focusActiveMatch();
  }

  private bindEvents(): void {
    const { signal } = this.ac;

    byId('btn-search').addEventListener('click', () => this.open(false), { signal });
    byId('btn-search-close').addEventListener('click', () => this.close(), { signal });
    byId('btn-toggle-replace').addEventListener(
      'click',
      () => this.replaceGroupEl.classList.toggle('is-open'),
      { signal }
    );

    this.inputQueryEl.addEventListener('input', () => this.runSearch(true), { signal });
    this.chkCaseEl.addEventListener('change', () => this.runSearch(true), { signal });
    this.inputQueryEl.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.stepMatch(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          this.close();
        }
      },
      { signal }
    );

    byId('btn-search-next').addEventListener('click', () => this.stepMatch(1), { signal });
    byId('btn-search-prev').addEventListener('click', () => this.stepMatch(-1), { signal });

    byId('btn-replace-one').addEventListener(
      'click',
      () => {
        const doc = this.options.getDocument();
        if (!doc || !this.options.canEdit()) return;
        if (this.activeIdx < 0 || this.activeIdx >= this.matches.length) return;
        const match = this.matches[this.activeIdx];
        const query = this.inputQueryEl.value;
        const caseSensitive = this.chkCaseEl.checked;
        const replacement = this.inputReplaceEl.value;
        const replaced = this.options.runDocumentMutation((activeDoc) =>
          replaceMatchAt(activeDoc, match, replacement, { query, caseSensitive })
        );
        if (replaced) {
          const dirtyFromPage = match.headerFooterContext ? 0 : getMatchPageIndex(doc, match);
          this.options.viewport.syncDocumentPages(doc, dirtyFromPage);
          this.options.onDocumentMutated();
          this.runSearch(false);
        } else {
          this.runSearch(false);
        }
      },
      { signal }
    );

    byId('btn-replace-all').addEventListener(
      'click',
      () => {
        const doc = this.options.getDocument();
        if (!doc || !this.options.canEdit()) return;
        const query = this.inputQueryEl.value;
        const replacement = this.inputReplaceEl.value;
        const caseSensitive = this.chkCaseEl.checked;
        const replaced = this.options.runDocumentMutation(
          (activeDoc) => replaceAllMatches(activeDoc, query, replacement, caseSensitive) > 0
        );
        if (replaced) {
          this.options.viewport.syncDocumentPages(doc, 0);
          this.options.onDocumentMutated();
          this.runSearch(true);
        }
      },
      { signal }
    );
  }
}
