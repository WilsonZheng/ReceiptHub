// The AI gateway only accepts images, so PDF pages are rendered to JPEG in the browser first.
// pdf.js is about 1 MB: it is imported lazily, only when someone actually sends a PDF.

export const PDF_RENDER_EDGE = 1600; // same long edge as photos (MAX_EDGE in image.ts)
const PDF_TEXT_LIMIT = 6_000;

export interface RasterizedPdf {
  pages: Blob[];
  /** Text layer of the rendered pages. Empty for scanned PDFs. */
  text: string;
}

export async function rasterizePdf(blob: Blob, maxPages: number): Promise<RasterizedPdf> {
  const [pdfjs, workerUrl] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl.default;
  const task = pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) });
  try {
    const doc = await task.promise;
    const pages: Blob[] = [];
    const texts: string[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, maxPages); n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = PDF_RENDER_EDGE / Math.max(base.width, base.height);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d unavailable');
      // PDFs are transparent by default; JPEG would turn that black.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      pages.push(
        await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('toBlob failed'))),
            'image/jpeg',
            0.85,
          ),
        ),
      );
      const content = await page.getTextContent();
      texts.push(
        content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim(),
      );
      page.cleanup();
    }
    return { pages, text: texts.filter(Boolean).join('\n').slice(0, PDF_TEXT_LIMIT) };
  } finally {
    // Frees the worker and the parsed document.
    void task.destroy();
  }
}
