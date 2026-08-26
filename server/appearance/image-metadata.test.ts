import { describe, expect, it } from "vitest";
import {
  AppearanceImageMetadataError,
  inspectStaticAppearanceImage,
} from "./image-metadata.js";

function chunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function png(width: number, height: number, animated = false): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(animated ? [chunk("acTL", Buffer.alloc(8))] : []),
    chunk("IDAT", Buffer.alloc(0)),
  ]);
}

function jpeg(width: number, height: number): Buffer {
  const frame = Buffer.alloc(11);
  frame.writeUInt16BE(11, 0);
  frame[2] = 8;
  frame.writeUInt16BE(height, 3);
  frame.writeUInt16BE(width, 5);
  frame[7] = 1;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0]),
    frame,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function webp(width: number, height: number, animated = false): Buffer {
  const extended = Buffer.alloc(10);
  extended[0] = animated ? 0x02 : 0;
  extended.writeUIntLE(width - 1, 4, 3);
  extended.writeUIntLE(height - 1, 7, 3);
  const body = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    Buffer.from("VP8X", "ascii"),
    Buffer.from([10, 0, 0, 0]),
    extended,
  ]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function secondGifFrame(bytes: Buffer): Buffer {
  const trailer = bytes.lastIndexOf(0x3b);
  const descriptor = bytes.indexOf(0x2c);
  if (trailer < 0 || descriptor < 0) throw new Error("invalid GIF fixture");
  return Buffer.concat([
    bytes.subarray(0, trailer),
    bytes.subarray(descriptor, trailer),
    bytes.subarray(trailer),
  ]);
}

describe("static appearance image metadata", () => {
  it("reads bounded PNG, JPEG, WebP, and GIF dimensions", () => {
    const gif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );
    expect(inspectStaticAppearanceImage("png", png(8, 9))).toEqual({
      width: 8,
      height: 9,
    });
    expect(inspectStaticAppearanceImage("jpeg", jpeg(10, 11))).toEqual({
      width: 10,
      height: 11,
    });
    expect(inspectStaticAppearanceImage("webp", webp(12, 13))).toEqual({
      width: 12,
      height: 13,
    });
    expect(inspectStaticAppearanceImage("gif", gif)).toEqual({
      width: 1,
      height: 1,
    });
  });

  it("rejects dimensions before publication", () => {
    expect(() => inspectStaticAppearanceImage("png", png(8_192, 8_192))).toThrow(
      AppearanceImageMetadataError,
    );
    try {
      inspectStaticAppearanceImage("png", png(8_192, 8_192));
    } catch (error) {
      expect(error).toMatchObject({ code: "dimensions" });
    }

    const gif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );
    const descriptor = gif.indexOf(0x2c);
    gif.writeUInt16LE(0xffff, descriptor + 5);
    gif.writeUInt16LE(0xffff, descriptor + 7);
    expect(() => inspectStaticAppearanceImage("gif", gif)).toThrow(
      AppearanceImageMetadataError,
    );
  });

  it("rejects every supported animated raster container", () => {
    const gif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );
    for (const [format, bytes] of [
      ["png", png(8, 8, true)],
      ["webp", webp(8, 8, true)],
      ["gif", secondGifFrame(gif)],
    ] as const) {
      try {
        inspectStaticAppearanceImage(format, bytes);
        throw new Error(`${format} fixture unexpectedly passed`);
      } catch (error) {
        expect(error).toMatchObject({ code: "animated" });
      }
    }
  });
});
