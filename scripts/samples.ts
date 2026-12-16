import sharp from "sharp";
import { PDFDocument, StandardFonts } from "pdf-lib";

/** Test files, generated so nothing binary lives in Git. */
export async function makeSamples(): Promise<Record<string, { body: Buffer; contentType: string }>> {
  const photo = await sharp({
    create: { width: 1600, height: 1000, channels: 3, background: { r: 36, g: 80, b: 214 } },
  })
    .composite([{
      input: Buffer.from('<svg width="1600" height="1000"><circle cx="800" cy="500" r="320" fill="#e9edf0"/></svg>'),
    }])
    .png()
    .toBuffer();
  const jpg = await sharp(photo).jpeg({ quality: 80 }).toBuffer();

  const doc = await PDFDocument.create();
  doc.setTitle("Sample report");
  doc.setAuthor("File processing platform");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i++) doc.addPage([595, 842]).drawText(`Page ${i}`, { x: 72, y: 760, size: 24, font });
  const pdf = Buffer.from(await doc.save());

  return {
    "photo.png": { body: photo, contentType: "image/png" },
    "photo.jpg": { body: jpg, contentType: "image/jpeg" },
    "report.pdf": { body: pdf, contentType: "application/pdf" },
    // Valid PDF header, garbage body: passes the Lambda's magic-byte check,
    // fails in the worker three times, lands in the DLQ.
    "broken.pdf": { body: Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 9 0 R >>\n% truncated\n"), contentType: "application/pdf" },
    // Valid PNG header, truncated data: same path as broken.pdf.
    "broken.png": { body: photo.subarray(0, 200), contentType: "image/png" },
    // Plain text pretending to be a PDF: rejected by the Lambda (validation).
    "not-really.pdf": { body: Buffer.from("just some text\n"), contentType: "application/pdf" },
  };
}
