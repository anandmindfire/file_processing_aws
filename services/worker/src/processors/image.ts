import sharp from "sharp";
import type { JobResult } from "@fpp/shared";

/**
 * Create a PNG thumbnail that fits inside size x size, keeping aspect ratio.
 * `failOn: "warning"` makes truncated/corrupt images throw instead of
 * producing a half-grey thumbnail, so broken files really fail (-> DLQ).
 */
export async function makeThumbnail(input: Buffer, size: number): Promise<{ body: Buffer; result: JobResult }> {
  const source = sharp(input, { failOn: "warning" });
  const meta = await source.metadata();
  const body = await source
    .rotate() // respect EXIF orientation from phone cameras
    .resize(size, size, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  return {
    body,
    result: { width: meta.width, height: meta.height, format: meta.format },
  };
}
