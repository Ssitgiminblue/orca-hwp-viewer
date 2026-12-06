import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { clonePosOrNull } from './cursor-utils';
import type { CursorPosition } from './types';

interface SnapshotEntry {
  id: number;
  caret: CursorPosition | null;
  at: number;
  coalesceKey?: string;
}

const DEFAULT_MAX_SNAPSHOTS = 24;
const COALESCE_WINDOW_MS = 500;

/**
 * Manages WASM document snapshots for multi-step Undo/Redo while respecting
 * `doc.snapshotCapacity()`.
 */
export class SnapshotHistory {
  private undoStack: SnapshotEntry[] = [];
  private redoStack: SnapshotEntry[] = [];
  private maxSnapshots = DEFAULT_MAX_SNAPSHOTS;

  syncCapacity(doc: HwpDocument): void {
    try {
      const cap = doc.snapshotCapacity();
      if (Number.isFinite(cap) && cap > 4) {
        this.maxSnapshots = Math.max(8, cap - 2);
      }
    } catch {
      this.maxSnapshots = DEFAULT_MAX_SNAPSHOTS;
    }
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  pushBeforeEdit(
    doc: HwpDocument,
    caretBefore: CursorPosition | null,
    coalesceKey?: string
  ): void {
    const now = Date.now();
    const top = this.undoStack[this.undoStack.length - 1];
    if (
      coalesceKey &&
      top &&
      top.coalesceKey === coalesceKey &&
      now - top.at < COALESCE_WINDOW_MS
    ) {
      top.at = now;
      this.discardAll(doc, this.redoStack);
      return;
    }

    this.discardAll(doc, this.redoStack);
    const id = doc.saveSnapshot();
    this.undoStack.push({
      id,
      caret: clonePosOrNull(caretBefore),
      at: now,
      coalesceKey
    });

    while (this.undoStack.length > this.maxSnapshots) {
      const evicted = this.undoStack.shift();
      if (evicted) {
        this.safeDiscard(doc, evicted.id);
      }
    }
  }

  commitPreparedSnapshot(
    doc: HwpDocument,
    id: number,
    caretBefore: CursorPosition | null
  ): void {
    this.discardAll(doc, this.redoStack);
    this.undoStack.push({
      id,
      caret: clonePosOrNull(caretBefore),
      at: Date.now()
    });

    while (this.undoStack.length > this.maxSnapshots) {
      const evicted = this.undoStack.shift();
      if (evicted) {
        this.safeDiscard(doc, evicted.id);
      }
    }
  }

  undo(
    doc: HwpDocument,
    currentCaret: CursorPosition | null
  ): { ok: boolean; caret: CursorPosition | null } {
    const target = this.undoStack.pop();
    if (!target) {
      return { ok: false, caret: currentCaret };
    }
    const redoId = doc.saveSnapshot();
    try {
      const raw = doc.restoreSnapshot(target.id);
      const parsed = JSON.parse(raw) as { ok?: boolean };
      if (!parsed.ok) {
        throw new Error('restoreSnapshot returned false');
      }
      this.redoStack.push({
        id: redoId,
        caret: clonePosOrNull(currentCaret),
        at: Date.now()
      });
      this.safeDiscard(doc, target.id);
      return { ok: true, caret: clonePosOrNull(target.caret) };
    } catch {
      this.safeDiscard(doc, redoId);
      this.undoStack.push(target);
      return { ok: false, caret: currentCaret };
    }
  }

  redo(
    doc: HwpDocument,
    currentCaret: CursorPosition | null
  ): { ok: boolean; caret: CursorPosition | null } {
    const target = this.redoStack.pop();
    if (!target) {
      return { ok: false, caret: currentCaret };
    }
    const undoId = doc.saveSnapshot();
    try {
      const raw = doc.restoreSnapshot(target.id);
      const parsed = JSON.parse(raw) as { ok?: boolean };
      if (!parsed.ok) {
        throw new Error('restoreSnapshot returned false');
      }
      this.undoStack.push({
        id: undoId,
        caret: clonePosOrNull(currentCaret),
        at: Date.now()
      });
      this.safeDiscard(doc, target.id);
      return { ok: true, caret: clonePosOrNull(target.caret) };
    } catch {
      this.safeDiscard(doc, undoId);
      this.redoStack.push(target);
      return { ok: false, caret: currentCaret };
    }
  }

  clear(doc: HwpDocument | null): void {
    if (doc) {
      this.discardAll(doc, this.undoStack);
      this.discardAll(doc, this.redoStack);
    } else {
      this.undoStack = [];
      this.redoStack = [];
    }
  }

  private discardAll(doc: HwpDocument, stack: SnapshotEntry[]): void {
    while (stack.length > 0) {
      const entry = stack.pop();
      if (entry) {
        this.safeDiscard(doc, entry.id);
      }
    }
  }

  private safeDiscard(doc: HwpDocument, id: number): void {
    try {
      doc.discardSnapshot(id);
    } catch {
      // Snapshot might already have been evicted by WASM cache
    }
  }
}
