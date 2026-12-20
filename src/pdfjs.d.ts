// The legacy build is the one that runs in Node (the default build needs DOM globals such as
// DOMMatrix). pdfjs-dist ships types for its main entry only, so the subpath is declared here
// with exactly the surface this project uses: open a document, count pages, read text items.
declare module 'pdfjs-dist/legacy/build/pdf.mjs' {
  export type TextItem = { str?: string; transform?: number[]; width?: number; height?: number };
  export type PdfPage = { getTextContent(): Promise<{ items: TextItem[] }>; cleanup?(): void };
  export type PdfDocument = {
    numPages: number;
    getPage(pageNumber: number): Promise<PdfPage>;
    destroy(): Promise<void>;
  };
  export function getDocument(options: {
    data: Uint8Array;
    useSystemFonts?: boolean;
    isEvalSupported?: boolean;
    verbosity?: number;
    standardFontDataUrl?: string;
  }): { promise: Promise<PdfDocument> };
}
