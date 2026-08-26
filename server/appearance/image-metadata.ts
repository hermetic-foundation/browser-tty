import {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
} from "../../shared/appearance-limits.js";

export type AppearanceImageFormat = "gif" | "jpeg" | "png" | "webp";

export type AppearanceImageMetadataErrorCode =
  | "animated"
  | "dimensions"
  | "invalid";

export class AppearanceImageMetadataError extends Error {
  override readonly name = "AppearanceImageMetadataError";

  public constructor(
    readonly code: AppearanceImageMetadataErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AppearanceImageMetadata {
  readonly height: number;
  readonly width: number;
}

function invalid(message: string): never {
  throw new AppearanceImageMetadataError("invalid", message);
}

function animated(): never {
  throw new AppearanceImageMetadataError(
    "animated",
    "animated images are not supported; use a video background",
  );
}

function bounded(width: number, height: number): AppearanceImageMetadata {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    invalid("image dimensions are missing or invalid");
  }
  if (
    width > MAX_BACKGROUND_MEDIA_DIMENSION ||
    height > MAX_BACKGROUND_MEDIA_DIMENSION ||
    width * height > MAX_BACKGROUND_MEDIA_PIXELS
  ) {
    throw new AppearanceImageMetadataError(
      "dimensions",
      `decoded image exceeds ${MAX_BACKGROUND_MEDIA_DIMENSION}px per dimension or ${MAX_BACKGROUND_MEDIA_PIXELS} pixels`,
    );
  }
  return Object.freeze({ width, height });
}

function pngMetadata(bytes: Buffer): AppearanceImageMetadata {
  if (bytes.length < 33 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    invalid("PNG is missing its leading IHDR chunk");
  }
  const metadata = bounded(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (!Number.isSafeInteger(end) || end > bytes.length) {
      invalid("PNG contains a truncated chunk");
    }
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL") animated();
    // APNG requires acTL before the first IDAT, so no later bytes need
    // inspection for motion once pixel data begins.
    if (type === "IDAT" || type === "IEND") break;
    offset = end;
  }
  return metadata;
}

function skipGifSubBlocks(bytes: Buffer, initialOffset: number): number {
  let offset = initialOffset;
  while (offset < bytes.length) {
    const length = bytes[offset] ?? 0;
    offset += 1;
    if (length === 0) return offset;
    if (offset + length > bytes.length) invalid("GIF contains truncated data");
    offset += length;
  }
  invalid("GIF contains unterminated image data");
}

function gifMetadata(bytes: Buffer): AppearanceImageMetadata {
  if (bytes.length < 13) invalid("GIF header is truncated");
  const metadata = bounded(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  const packed = bytes[10] ?? 0;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    offset += 3 * 2 ** ((packed & 0x07) + 1);
  }
  if (offset > bytes.length) invalid("GIF color table is truncated");
  let frames = 0;
  while (offset < bytes.length) {
    const introducer = bytes[offset];
    offset += 1;
    if (introducer === 0x3b) {
      if (frames === 0) invalid("GIF contains no image frame");
      return metadata;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) invalid("GIF extension is truncated");
      offset += 1;
      offset = skipGifSubBlocks(bytes, offset);
      continue;
    }
    if (introducer !== 0x2c || offset + 9 > bytes.length) {
      invalid("GIF contains an invalid block");
    }
    frames += 1;
    if (frames > 1) animated();
    const left = bytes.readUInt16LE(offset);
    const top = bytes.readUInt16LE(offset + 2);
    const frame = bounded(
      bytes.readUInt16LE(offset + 4),
      bytes.readUInt16LE(offset + 6),
    );
    if (
      left + frame.width > metadata.width ||
      top + frame.height > metadata.height
    ) {
      invalid("GIF image frame exceeds its logical screen");
    }
    const descriptorPacked = bytes[offset + 8] ?? 0;
    offset += 9;
    if ((descriptorPacked & 0x80) !== 0) {
      offset += 3 * 2 ** ((descriptorPacked & 0x07) + 1);
    }
    if (offset >= bytes.length) invalid("GIF image descriptor is truncated");
    offset += 1; // LZW minimum code size.
    offset = skipGifSubBlocks(bytes, offset);
  }
  invalid("GIF is missing its trailer");
}

// Browsers consistently support the baseline, extended sequential, and
// progressive non-hierarchical Huffman frame types. Reject the differential,
// hierarchical, and arithmetic families rather than pretending their more
// complex frame structure has been bounded by this small parser.
const JPEG_START_OF_FRAME = new Set([0xc0, 0xc1, 0xc2]);

function jpegMetadata(bytes: Buffer): AppearanceImageMetadata {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    invalid("JPEG is missing its start marker");
  }
  let offset = 2;
  while (offset < bytes.length) {
    while (offset < bytes.length && bytes[offset] !== 0xff) offset += 1;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) invalid("JPEG segment is truncated");
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) {
      invalid("JPEG contains an invalid segment length");
    }
    if (JPEG_START_OF_FRAME.has(marker)) {
      if (length < 7) invalid("JPEG frame header is truncated");
      return bounded(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    }
    offset += length;
  }
  invalid("JPEG is missing a supported frame header");
}

function uint24LittleEndian(bytes: Buffer, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16)
  );
}

function webpMetadata(bytes: Buffer): AppearanceImageMetadata {
  if (
    bytes.length < 20 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WEBP"
  ) {
    invalid("WebP header is truncated");
  }
  let dimensions: AppearanceImageMetadata | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    const end = data + length;
    if (!Number.isSafeInteger(end) || end > bytes.length) {
      invalid("WebP contains a truncated chunk");
    }
    if (type === "ANIM" || type === "ANMF") animated();
    if (type === "VP8X") {
      if (length < 10) invalid("WebP extended header is truncated");
      if (((bytes[data] ?? 0) & 0x02) !== 0) animated();
      dimensions = bounded(
        uint24LittleEndian(bytes, data + 4) + 1,
        uint24LittleEndian(bytes, data + 7) + 1,
      );
    } else if (type === "VP8 ") {
      if (
        length < 10 ||
        bytes[data + 3] !== 0x9d ||
        bytes[data + 4] !== 0x01 ||
        bytes[data + 5] !== 0x2a
      ) {
        invalid("WebP lossy frame header is invalid");
      }
      dimensions = bounded(
        bytes.readUInt16LE(data + 6) & 0x3fff,
        bytes.readUInt16LE(data + 8) & 0x3fff,
      );
    } else if (type === "VP8L") {
      if (length < 5 || bytes[data] !== 0x2f) {
        invalid("WebP lossless frame header is invalid");
      }
      const packed = bytes.readUInt32LE(data + 1);
      dimensions = bounded(
        (packed & 0x3fff) + 1,
        ((packed >>> 14) & 0x3fff) + 1,
      );
    }
    offset = end + (length & 1);
  }
  if (dimensions === undefined) invalid("WebP is missing image dimensions");
  return dimensions;
}

/** Validate dimensions before publication and reject every animated image. */
export function inspectStaticAppearanceImage(
  format: AppearanceImageFormat,
  bytes: Buffer,
): AppearanceImageMetadata {
  if (format === "png") return pngMetadata(bytes);
  if (format === "jpeg") return jpegMetadata(bytes);
  if (format === "webp") return webpMetadata(bytes);
  return gifMetadata(bytes);
}
