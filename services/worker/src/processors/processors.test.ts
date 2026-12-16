import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { makeThumbnail } from "./image.js";
import { readPdfMetadata } from "./pdf.js";

test("makes a thumbnail that fits the box", async () => {
  const png = await sharp({ create: { width: 1200, height: 600, channels: 3, background: "#3366ff" } }).png().toBuffer();
  const { body, result } = await makeThumbnail(png, 256);
  const meta = await sharp(body).metadata();
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 128);
  assert.equal(result.width, 1200);
});

test("rejects a truncated png", async () => {
  const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: "#ff0000" } }).png().toBuffer();
  await assert.rejects(makeThumbnail(png.subarray(0, 60), 256));
});

test("reads pdf page count and title", async () => {
  const doc = await PDFDocument.create();
  doc.setTitle("Quarterly report");
  doc.addPage([595, 842]);
  doc.addPage([595, 842]);
  const bytes = Buffer.from(await doc.save());
  const { result, body } = await readPdfMetadata(bytes);
  assert.equal(result.pageCount, 2);
  assert.equal(result.title, "Quarterly report");
  assert.equal(JSON.parse(body.toString()).pages.length, 2);
});

test("rejects a broken pdf", async () => {
  await assert.rejects(readPdfMetadata(Buffer.from("%PDF-1.7\nthis is not really a pdf\n")));
});
