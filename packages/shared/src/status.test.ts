import { test } from "node:test";
import assert from "node:assert/strict";
import { canTransition } from "./status.js";
import { jobIdFromUploadKey, sanitizeFileName, sniffContentType, uploadKey } from "./files.js";

test("status can never move backwards from COMPLETED", () => {
  for (const to of ["PENDING", "PROCESSING", "FAILED"] as const) {
    assert.equal(canTransition("COMPLETED", to), false);
  }
});

test("retry is only allowed from FAILED", () => {
  assert.equal(canTransition("FAILED", "PENDING"), true);
  assert.equal(canTransition("PROCESSING", "PENDING"), false);
});

test("redelivery may re-claim a PROCESSING job", () => {
  assert.equal(canTransition("PROCESSING", "PROCESSING"), true);
});

test("upload keys round-trip the jobId", () => {
  const id = "3f8a2b1c-1111-4a2b-9c3d-123456789abc";
  assert.equal(jobIdFromUploadKey(uploadKey(id, "my photo.png")), id);
  assert.equal(jobIdFromUploadKey("uploads/not-a-uuid/x.png"), undefined);
});

test("file names are sanitised", () => {
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("résumé final (2).pdf"), "r_sum_final_2_.pdf");
});

test("magic bytes are detected", () => {
  assert.equal(sniffContentType(new TextEncoder().encode("%PDF-1.7")), "application/pdf");
  assert.equal(sniffContentType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffContentType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffContentType(new TextEncoder().encode("hello")), undefined);
});
