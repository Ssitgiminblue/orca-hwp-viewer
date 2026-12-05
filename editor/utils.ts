import type { PageInfo } from './types';

export const DEFAULT_A4_WIDTH = 793.7;
export const DEFAULT_A4_HEIGHT = 1122.5;

export function defaultPageInfo(pageIndex: number): PageInfo {
  return {
    pageIndex,
    width: DEFAULT_A4_WIDTH,
    height: DEFAULT_A4_HEIGHT,
    sectionIndex: 0,
    marginLeft: 113.4,
    marginRight: 113.4,
    marginTop: 75.6,
    marginBottom: 56.7
  };
}

export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element: #${id}`);
  }
  return el as T;
}

export function detectInitialColorScheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('light')) {
    return 'light';
  }
  return 'dark';
}

export function sanitizeExportFileName(
  raw: string,
  fallback = '한글 문서',
  stripDirectory = true
): string {
  const source = stripDirectory ? (raw.split(/[\\/]/).pop() ?? '') : raw;
  const withoutExt = source.replace(/\.(hwpx|hwp|hml)$/i, '');
  const cleaned = withoutExt
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned) {
    return fallback;
  }
  if (cleaned.length <= 60) {
    return cleaned;
  }
  const truncated = cleaned.slice(0, 60).trim().replace(/\.+$/g, '').trim();
  return truncated || fallback;
}
