export type SourceFormat = 'hwp' | 'hwpx' | 'hml';

export type ZoomMode = 'fit-width' | 'fit-page' | number;

export interface DocumentInfo {
  version?: string;
  sectionCount: number;
  pageCount: number;
  encrypted?: boolean;
  hwp3Variant?: boolean;
  fallbackFont?: string;
  fontsUsed?: string[];
  distribution?: boolean;
  isDistribution?: boolean;
  viewOnly?: boolean;
  readOnly?: boolean;
}

export interface PageInfo {
  pageIndex: number;
  width: number;
  height: number;
  sectionIndex: number;
  marginLeft: number;
  marginRight: number;
  marginTop: number;
  marginBottom: number;
  marginHeader?: number;
  marginFooter?: number;
}

export interface CellPathStep {
  controlIndex: number;
  cellIndex: number;
  cellParaIndex: number;
}

export interface BodyCursor {
  kind: 'body';
  sectionIndex: number;
  paragraphIndex: number;
  charOffset: number;
}

export interface CellCursor {
  kind: 'cell';
  sectionIndex: number;
  parentParaIndex: number;
  controlIndex: number;
  cellIndex: number;
  cellParaIndex: number;
  charOffset: number;
  cellPath?: CellPathStep[];
}

export interface FootnoteCursor {
  kind: 'footnote';
  sectionIndex: number;
  parentParaIndex: number;
  controlIndex: number;
  fnParaIndex: number;
  charOffset: number;
  pageIndex: number;
  footnoteIndex: number;
  footnoteNumber?: number;
}

export interface HeaderFooterCursor {
  kind: 'headerFooter';
  sectionIndex: number;
  isHeader: boolean;
  applyTo: number;
  hfParaIndex: number;
  charOffset: number;
  pageIndex: number;
}

export type CursorPosition = BodyCursor | CellCursor | FootnoteCursor | HeaderFooterCursor;

export interface CursorRect {
  pageIndex: number;
  x: number;
  y: number;
  height: number;
  cellBounds?: { x: number; y: number; w: number; h: number };
  cellOverflowed?: boolean;
}

export interface SelectionRect {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HitTestResponse {
  sectionIndex: number;
  paragraphIndex: number;
  charOffset: number;
  parentParaIndex?: number;
  controlIndex?: number;
  cellIndex?: number;
  cellParaIndex?: number;
  cellPath?: CellPathStep[];
  cursorRect?: CursorRect;
}

export interface LineInfo {
  lineIndex: number;
  lineCount: number;
  charStart: number;
  charEnd: number;
}

export interface CharProps {
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  textColor?: string;
  shadeColor?: string;
}

export type TextAlignment = 'left' | 'center' | 'right' | 'justify' | 'distribute';

export interface ParaProps {
  alignment?: TextAlignment | string;
  lineSpacing?: number;
  paraLevel?: number;
  headType?: string;
}

export interface StyleItem {
  id: number;
  name: string;
  englishName?: string;
  type?: number;
  nextStyleId?: number;
  paraShapeId?: number;
  charShapeId?: number;
}

export interface OutlineItem {
  level: number;
  number: string;
  title: string;
  /** 1-based page number from @rhwp/core getOutlineNavigation */
  page: number;
  section: number;
  paragraph: number;
}

export interface BookmarkItem {
  name: string;
  section?: number;
  paragraph?: number;
  page?: number;
}

export interface SearchMatch {
  sectionIndex: number;
  paragraphIndex: number;
  charOffset: number;
  length: number;
  cellContext?: {
    parentPara: number;
    ctrlIdx: number;
    cellIdx: number;
    cellPara: number;
  };
  footnoteContext?: {
    parentPara: number;
    ctrlIdx: number;
    fnPara: number;
  };
  headerFooterContext?: {
    isHeader: boolean;
    applyTo: number;
    hfPara: number;
  };
}

export interface ContentLossItem {
  kind?: string;
  message?: string;
  description?: string;
  [key: string]: unknown;
}

export interface ContentLossReport {
  schemaVersion?: number;
  outputFormat?: string;
  count: number;
  losses: ContentLossItem[];
}

export interface CellInfo {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

export interface TableDimensions {
  rowCount: number;
  colCount: number;
  cellCount: number;
}
