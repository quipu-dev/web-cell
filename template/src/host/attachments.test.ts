import { describe, expect, it } from "vitest";
import { dimensionsOf, imageRefList, imageRefOf, mediaTypeOfBuffer } from "./attachments.js";

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function gif(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return bytes;
}

function jpeg(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  return bytes;
}

function webpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

function webpLossless(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  const w = width - 1;
  const h = height - 1;
  bytes[21] = w & 0xff;
  bytes[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  bytes[23] = (h >> 2) & 0xff;
  bytes[24] = (h >> 10) & 0x0f;
  return bytes;
}

describe("attachment sniffing", () => {
  it("recognises PNG, JPEG, GIF and WebP by their bytes", () => {
    expect(mediaTypeOfBuffer(png(1, 1))).toBe("image/png");
    expect(mediaTypeOfBuffer(jpeg(1, 1))).toBe("image/jpeg");
    expect(mediaTypeOfBuffer(gif(1, 1))).toBe("image/gif");
    expect(mediaTypeOfBuffer(webpVp8x(1, 1))).toBe("image/webp");
  });

  it("rejects bytes that are not one of the four formats", () => {
    expect(mediaTypeOfBuffer(new Uint8Array(0))).toBeUndefined();
    expect(mediaTypeOfBuffer(new TextEncoder().encode("not an image"))).toBeUndefined();
    expect(mediaTypeOfBuffer(new Uint8Array([0x89, 0x50, 0x4e]))).toBeUndefined();
  });

  it("reads dimensions from each format's header", () => {
    expect(dimensionsOf(png(640, 480), "image/png")).toEqual({ width: 640, height: 480 });
    expect(dimensionsOf(gif(32, 16), "image/gif")).toEqual({ width: 32, height: 16 });
    expect(dimensionsOf(jpeg(800, 600), "image/jpeg")).toEqual({ width: 800, height: 600 });
    expect(dimensionsOf(webpVp8x(300, 200), "image/webp")).toEqual({ width: 300, height: 200 });
    expect(dimensionsOf(webpLossless(1024, 768), "image/webp")).toEqual({ width: 1024, height: 768 });
  });

  it("returns undefined for a truncated or corrupt header", () => {
    expect(dimensionsOf(new Uint8Array(4), "image/png")).toBeUndefined();
    expect(dimensionsOf(new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]), "image/jpeg")).toBeUndefined();
  });
});

describe("stored image references", () => {
  const id = `sha256:${"a".repeat(64)}`;

  it("accepts a content-addressed reference and keeps its metadata", () => {
    expect(imageRefOf({ id, mediaType: "image/png", bytes: 12, width: 3, height: 4, name: "a.png" })).toEqual({
      id,
      mediaType: "image/png",
      bytes: 12,
      width: 3,
      height: 4,
      name: "a.png"
    });
  });

  it("drops malformed ids and non-objects", () => {
    expect(imageRefOf({ id: "not-a-hash", mediaType: "image/png" })).toBeUndefined();
    expect(imageRefOf({ id, mediaType: "image/png" })).toBeUndefined();
    expect(imageRefOf(null)).toBeUndefined();
    expect(imageRefList("nope")).toBeUndefined();
    expect(imageRefList([{}, { id, mediaType: "image/png", bytes: 1, width: 1, height: 1 }])).toHaveLength(1);
    expect(imageRefList([])).toBeUndefined();
  });
});
