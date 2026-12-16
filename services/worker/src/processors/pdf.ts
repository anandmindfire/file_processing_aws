import { PDFDocument } from "pdf-lib";
import type { JobResult } from "@fpp/shared";

const MAX_PAGES_DESCRIBED = 50;

/** Read page count and document info. Throws for unreadable PDFs. */
export async function readPdfMetadata(input: Buffer): Promise<{ body: Buffer; result: JobResult }> {
  const pdf = await PDFDocument.load(input, {
    updateMetadata: false, // we are reading, not rewriting
    ignoreEncryption: true, // page count is still readable on encrypted files
    throwOnInvalidObject: true,
  });
  const pageCount = pdf.getPageCount();
  if (pageCount === 0) throw new Error("PDF has no readable pages");

  const iso = (d: Date | undefined) => (d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined);
  const result: JobResult = {
    pageCount,
    title: pdf.getTitle(),
    author: pdf.getAuthor(),
    subject: pdf.getSubject(),
    creator: pdf.getCreator(),
    producer: pdf.getProducer(),
    creationDate: iso(pdf.getCreationDate()),
    modificationDate: iso(pdf.getModificationDate()),
  };
  const pages = pdf
    .getPages()
    .slice(0, MAX_PAGES_DESCRIBED)
    .map((page, i) => ({ page: i + 1, width: Math.round(page.getWidth()), height: Math.round(page.getHeight()) }));

  const body = Buffer.from(JSON.stringify({ ...result, pages }, null, 2));
  return { body, result };
}
