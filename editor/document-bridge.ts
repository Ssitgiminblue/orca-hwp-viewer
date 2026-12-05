import { detectFormatFromBytes, normalizeSourceFormat } from './engine';
import type { SourceFormat } from './types';
import { toExactArrayBuffer } from './utils';

export interface DocumentPayload {
  bytes: Uint8Array;
  fileType: SourceFormat;
}

export interface DocumentBridge {
  readonly current: DocumentPayload;
  readonly readOnly: boolean;
  readonly fileName: string | null;
  commitChange(bytes: Uint8Array, fileType: SourceFormat): void;
  flush(): Promise<void>;
  onExternalReplace(handler: (next: DocumentPayload) => void): () => void;
  dispose(): void;
}

function extractHostFileName(doc: unknown): string | null {
  if (!doc || typeof doc !== 'object') {
    return null;
  }
  const record = doc as Record<string, unknown>;
  for (const key of ['fileName', 'name', 'path'] as const) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function toUint8Array(content: { kind: 'text'; text: string } | { kind: 'bytes'; bytes: ArrayBuffer }): Uint8Array {
  if (content.kind === 'bytes') {
    return new Uint8Array(content.bytes.slice(0));
  }
  return new TextEncoder().encode(content.text);
}

/**
 * Connects the HWP editor frame to `orca.document.session`.
 * Never calls `session.change` on load so read-only viewing keeps tabs clean.
 */
export async function startDocumentBridge(options?: {
  debounceMs?: number;
}): Promise<DocumentBridge> {
  const docApi = orca.document;
  if (!docApi) {
    throw new Error('이 모듈은 Orca 커스텀 에디터 환경에서만 실행할 수 있습니다.');
  }

  const initialDoc = await docApi.get();
  let currentFileName = extractHostFileName(initialDoc);
  let hintedType: SourceFormat = initialDoc.fileType
    ? normalizeSourceFormat(initialDoc.fileType)
    : 'hwpx';

  const session = await docApi.session<DocumentPayload>({
    debounceMs: options?.debounceMs ?? 400,
    decode: (content) => {
      const bytes = toUint8Array(content);
      const fileType =
        bytes.byteLength === 0
          ? hintedType
          : detectFormatFromBytes(bytes, hintedType);
      return { bytes, fileType };
    },
    encode: (payload) => ({
      kind: 'bytes',
      bytes: toExactArrayBuffer(payload.bytes)
    })
  });

  if (session.value.bytes.byteLength > 0) {
    hintedType = detectFormatFromBytes(session.value.bytes, initialDoc.fileType);
  }

  const listeners = new Set<(next: DocumentPayload) => void>();
  const docChangeSub = docApi.onDidChange((doc) => {
    const nextName = extractHostFileName(doc);
    if (nextName) {
      currentFileName = nextName;
    }
  });
  const replaceSub = session.onReplace((next) => {
    for (const listener of listeners) {
      listener(next);
    }
  });

  return {
    get current() {
      return session.value;
    },
    get readOnly() {
      return session.readOnly;
    },
    get fileName() {
      return currentFileName;
    },
    commitChange(bytes: Uint8Array, fileType: SourceFormat) {
      if (session.readOnly) {
        return;
      }
      hintedType = fileType;
      session.change({
        bytes: new Uint8Array(bytes),
        fileType
      });
    },
    flush() {
      return session.flush();
    },
    onExternalReplace(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    dispose() {
      docChangeSub.dispose();
      replaceSub.dispose();
      listeners.clear();
      session.dispose();
    }
  };
}
