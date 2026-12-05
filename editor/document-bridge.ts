import { detectFormatFromBytes, normalizeSourceFormat } from './engine';
import type { SourceFormat } from './types';

export interface DocumentPayload {
  bytes: Uint8Array;
  fileType: SourceFormat;
}

export interface DocumentBridge {
  readonly current: DocumentPayload;
  readonly readOnly: boolean;
  commitChange(bytes: Uint8Array, fileType: SourceFormat): void;
  flush(): Promise<void>;
  onExternalReplace(handler: (next: DocumentPayload) => void): () => void;
  dispose(): void;
}

function toUint8Array(content: { kind: 'text'; text: string } | { kind: 'bytes'; bytes: ArrayBuffer }): Uint8Array {
  if (content.kind === 'bytes') {
    return new Uint8Array(content.bytes.slice(0));
  }
  return new TextEncoder().encode(content.text);
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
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
      replaceSub.dispose();
      listeners.clear();
      session.dispose();
    }
  };
}
