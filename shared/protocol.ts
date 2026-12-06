export type FontSourceKind = 'hancom' | 'user' | 'system' | 'custom';

export interface FontFaceRecord {
  id: string;
  family: string;
  aliases: string[];
  weight: number;
  italic: boolean;
  sizeBytes: number;
  source: FontSourceKind;
}

export interface FontFamilySummary {
  name: string;
  aliases: string[];
  source: FontSourceKind;
  faces: FontFaceRecord[];
}

export interface FontCatalogResponse {
  families: FontFamilySummary[];
  scannedDirCount: number;
  totalFaces: number;
}

export interface FontChunkRequest {
  id: string;
  offset: number;
  length: number;
}

export interface FontChunkResponse {
  id: string;
  offset: number;
  chunkBase64: string;
  totalBytes: number;
  done: boolean;
}

declare module 'orca' {
  interface PluginRequests {
    'fonts.catalog': {
      input: Record<string, never>;
      output: FontCatalogResponse;
    };
    'fonts.readChunk': {
      input: FontChunkRequest;
      output: FontChunkResponse;
    };
  }
}
