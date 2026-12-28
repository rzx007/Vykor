import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

export const MAX_PDF_BYTES = 64 * 1024 * 1024;
export const MAX_PDF_PAGES = 3000;
const MAX_PDF_CHARS = 8_000_000;
// Recognition takes seconds per page, so one Read never recognizes more than this many.
export const MAX_PDF_OCR_PAGES = 30;
const OCR_IMAGE_EDGE = 2000;
// Paged Read calls ask for the same document repeatedly, and scans are expensive to redo.
const cache = new Map<string, string>();

export type RecognizePageImage = (png: Uint8Array, signal?: AbortSignal) => Promise<string>;

/** Reads the text layer; pages without one are rendered and recognized when `recognize` is given. */
export async function readPdfBytes(bytes: Uint8Array, options: { signal?: AbortSignal; recognize?: RecognizePageImage } = {}): Promise<string> {
  options.signal?.throwIfAborted();
  if (bytes.byteLength > MAX_PDF_BYTES) throw new Error("PDF 文件超过 64 MB，请拆分后重试。");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const key = `${digest}:${options.recognize ? "ocr" : "text"}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  // The legacy build is the one pdfjs supports under Node.
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve("pdfjs-dist/package.json"));
  const pdfjs = (await import(pathToFileURL(join(root, "legacy/build/pdf.mjs")).href)) as typeof import("pdfjs-dist");
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), // pdfjs takes ownership of the buffer
    cMapUrl: join(root, "cmaps") + "/",
    cMapPacked: true,
    standardFontDataUrl: join(root, "standard_fonts") + "/",
    isEvalSupported: false,
    verbosity: 0,
  });
  try {
    const document = await task.promise.catch((error: unknown) => {
      throw new Error((error as Error)?.name === "PasswordException"
        ? "PDF 已加密，请先解除密码后重新上传。"
        : "无法解析这个 PDF，文件可能已损坏。");
    });
    if (document.numPages > MAX_PDF_PAGES) throw new Error(`PDF 超过 ${MAX_PDF_PAGES} 页，请拆分后重试。`);
    const pages: string[] = [];
    let chars = 0, readable = 0, recognized = 0;
    for (let number = 1; number <= document.numPages; number++) {
      options.signal?.throwIfAborted();
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      let text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("")
        .trim();
      let block = text ? `[第 ${number} 页]\n${text}` : `[第 ${number} 页：没有可提取的文字]`;
      if (!text && options.recognize) {
        if (recognized >= MAX_PDF_OCR_PAGES) block = `[第 ${number} 页：扫描页超出识别上限，未读取]`;
        else {
          recognized++;
          try {
            text = (await options.recognize(await renderPage(document, page), options.signal)).trim();
          } catch (error) {
            options.signal?.throwIfAborted();
            throw new Error(`扫描页识别失败：${error instanceof Error ? error.message : String(error)}`);
          }
          if (text) block = `[第 ${number} 页，以下为扫描识别文字，可能有误]\n${text}`;
        }
      }
      page.cleanup();
      if (text) readable++;
      pages.push(block);
      chars += text.length;
      if (chars > MAX_PDF_CHARS) throw new Error("PDF 文字内容过多，请拆分后重试。");
    }
    if (!readable) throw new Error(options.recognize
      ? "这个 PDF 没有识别到任何文字。"
      : "这个 PDF 没有可提取的文字，可能是扫描件，暂时无法读取。");
    const result = pages.join("\n");
    cache.set(key, result);
    if (cache.size > 4) cache.delete(cache.keys().next().value!);
    return result;
  } finally {
    await task.destroy();
  }
}

async function renderPage(document: PDFDocumentProxy, page: PDFPageProxy): Promise<Uint8Array> {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: OCR_IMAGE_EDGE / Math.max(base.width, base.height) });
  // Under Node, pdfjs backs this factory with @napi-rs/canvas.
  const factory = document.canvasFactory as {
    create(width: number, height: number): { canvas: { toBuffer(type: "image/png"): Uint8Array }; context: object };
    destroy(target: object): void;
  };
  const target = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvas: target.canvas as never, canvasContext: target.context as never, viewport }).promise;
    return target.canvas.toBuffer("image/png");
  } finally {
    factory.destroy(target);
  }
}
