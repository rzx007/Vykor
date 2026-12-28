import { describe, expect, it, vi } from "vitest";

import { MAX_PDF_OCR_PAGES, readPdfBytes } from "../pdf-text.js";

describe("readPdfBytes", () => {
  it("labels the text of each page and marks pages without text", async () => {
    const text = await readPdfBytes(pdfOf(["Hello first page", "", "Third page"]));
    expect(text).toBe("[第 1 页]\nHello first page\n[第 2 页：没有可提取的文字]\n[第 3 页]\nThird page");
  });

  it("explains that a PDF without any text is probably a scan", async () => {
    await expect(readPdfBytes(pdfOf([""]))).rejects.toThrow("扫描件");
  });

  it("recognizes pages without a text layer and keeps the others", async () => {
    const recognize = vi.fn(async (image: Uint8Array) => {
      expect([...image.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      return "scanned words";
    });

    const text = await readPdfBytes(pdfOf(["Typed page", ""]), { recognize });

    expect(text).toBe("[第 1 页]\nTyped page\n[第 2 页，以下为扫描识别文字，可能有误]\nscanned words");
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it("stops recognizing after the page limit and says so", async () => {
    const recognize = vi.fn(async () => "words");

    const text = await readPdfBytes(pdfOf(Array(MAX_PDF_OCR_PAGES + 1).fill("")), { recognize });

    expect(recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(text).toContain(`[第 ${MAX_PDF_OCR_PAGES + 1} 页：扫描页超出识别上限，未读取]`);
  });

  it("reports a recognition failure instead of returning partial text", async () => {
    const recognize = vi.fn(async () => { throw new Error("engine missing"); });

    await expect(readPdfBytes(pdfOf(["Typed", ""]), { recognize })).rejects.toThrow("扫描页识别失败：engine missing");
  });

  it("rejects bytes that are not a PDF", async () => {
    await expect(readPdfBytes(new TextEncoder().encode("not a pdf"))).rejects.toThrow("无法解析");
  });
});

/** Smallest useful PDF: one Helvetica line per page. */
function pdfOf(pages: string[]): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  pages.forEach((text, i) => {
    const content = text ? `BT /F1 12 Tf 20 100 Td (${text}) Tj ET` : "";
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  });
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(body);
}
