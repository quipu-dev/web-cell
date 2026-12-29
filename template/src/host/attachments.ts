/**
 * Image attachments: bytes the model has seen, frozen at the moment they were
 * admitted.
 *
 * A path is not a durable reference — the file behind it can change, move or
 * disappear, and a transcript that says "look at img.png" would reconstruct a
 * different past on every request. An admitted image is content-addressed and
 * immutable, so "what the model saw" is a function of the session log alone.
 *
 * The object lives at `data/attachments/v1/<sha256 hex>` in the cell's tree.
 * Nothing on the read path re-encodes: a later encoder version must not rewrite
 * an object that history already points at, or every request after that point
 * would lose its cached prefix.
 */
import type { Vfs } from "./vfs.js";

/** Source limits, checked before anything reaches a model. */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const MAX_EDGE = 16_384;

const DIR = "data/attachments/v1";
const ID_RE = /^sha256:[0-9a-f]{64}$/;

/** One admitted picture, as the session log records it (never the bytes). */
export type ImageRef = {
  id: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  /** Display name only; never a path. */
  name?: string;
};

/** Provider-accepted formats, judged by the bytes rather than the file name. */
export function mediaTypeOfBuffer(data: Uint8Array): string | undefined {
  if (data.length >= 8 && matches(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6) {
    const head = ascii(data, 0, 6);
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (data.length >= 12 && ascii(data, 0, 4) === "RIFF" && ascii(data, 8, 12) === "WEBP") {
    return "image/webp";
  }
  return undefined;
}

function matches(data: Uint8Array, offset: number, bytes: number[]): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (data[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function ascii(data: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...data.subarray(start, end));
}

function u16be(data: Uint8Array, offset: number): number {
  return (data[offset]! << 8) | data[offset + 1]!;
}

function u16le(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}

function u32be(data: Uint8Array, offset: number): number {
  return ((data[offset]! << 24) | (data[offset + 1]! << 16) | (data[offset + 2]! << 8) | data[offset + 3]!) >>> 0;
}

/** Pixel dimensions straight from the header; undefined when unreadable. */
export function dimensionsOf(data: Uint8Array, mediaType: string): { width: number; height: number } | undefined {
  try {
    if (mediaType === "image/png" && data.length >= 24) {
      return { width: u32be(data, 16), height: u32be(data, 20) };
    }
    if (mediaType === "image/gif" && data.length >= 10) {
      return { width: u16le(data, 6), height: u16le(data, 8) };
    }
    if (mediaType === "image/webp" && data.length >= 30) {
      const chunk = ascii(data, 12, 16);
      if (chunk === "VP8X") {
        const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
        const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
        return { width, height };
      }
      if (chunk === "VP8 ") {
        return { width: u16le(data, 26) & 0x3fff, height: u16le(data, 28) & 0x3fff };
      }
      if (chunk === "VP8L") {
        const b0 = data[21]!;
        const b1 = data[22]!;
        const b2 = data[23]!;
        const b3 = data[24]!;
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
      return undefined;
    }
    if (mediaType === "image/jpeg") {
      let offset = 2;
      while (offset + 9 < data.length) {
        if (data[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = data[offset + 1]!;
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: u16be(data, offset + 7), height: u16be(data, offset + 5) };
        }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          offset += 2;
          continue;
        }
        const length = u16be(data, offset + 2);
        if (length < 2) return undefined;
        offset += 2 + length;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** A stored reference from a record's `images`/`image` field. */
export function imageRefOf(value: unknown): ImageRef | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.mediaType !== "string") return undefined;
  if (!ID_RE.test(record.id)) return undefined;
  if (typeof record.bytes !== "number" || typeof record.width !== "number" || typeof record.height !== "number") {
    return undefined;
  }
  return {
    id: record.id,
    mediaType: record.mediaType,
    bytes: record.bytes,
    width: record.width,
    height: record.height,
    ...(typeof record.name === "string" && record.name !== "" ? { name: record.name } : {})
  };
}

export function imageRefList(value: unknown): ImageRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = value.map(imageRefOf).filter((ref): ref is ImageRef => ref !== undefined);
  return refs.length === 0 ? undefined : refs;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < data.length; offset += chunk) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export class AttachmentStore {
  readonly #vfs: Vfs;
  #refs = new Map<string, ImageRef>();
  #urls = new Map<string, string>();

  constructor(vfs: Vfs) {
    this.#vfs = vfs;
  }

  #fileOf(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`非法附件 id：${String(id)}`);
    return `${DIR}/${id.slice("sha256:".length)}`;
  }

  async has(id: string): Promise<boolean> {
    try {
      return (await this.#vfs.stat(this.#fileOf(id))).kind === "file";
    } catch {
      return false;
    }
  }

  /**
   * Validate format and dimensions, address by content, store once. The same
   * bytes admitted twice yield the same id and never rewrite the object.
   */
  async admit(data: Uint8Array, name?: string): Promise<ImageRef> {
    if (data.length === 0) throw new Error("图片为空");
    if (data.length > MAX_SOURCE_BYTES) throw new Error(`图片太大（上限 ${MAX_SOURCE_BYTES} 字节）`);
    const mediaType = mediaTypeOfBuffer(data);
    if (mediaType === undefined) throw new Error("不支持的图片格式（只接受 PNG / JPEG / GIF / WebP）");
    const dims = dimensionsOf(data, mediaType);
    if (dims === undefined || dims.width <= 0 || dims.height <= 0) throw new Error("读不出图片尺寸（文件可能损坏）");
    if (dims.width > MAX_EDGE || dims.height > MAX_EDGE) {
      throw new Error(`图片尺寸太大（上限 ${MAX_EDGE}px）`);
    }
    const id = `sha256:${await sha256Hex(data)}`;
    const ref: ImageRef = {
      id,
      mediaType,
      bytes: data.length,
      width: dims.width,
      height: dims.height,
      ...(typeof name === "string" && name !== "" ? { name } : {})
    };
    this.#refs.set(id, ref);
    if (!(await this.has(id))) await this.#vfs.writeBytes(this.#fileOf(id), data);
    return ref;
  }

  async read(id: string): Promise<Uint8Array> {
    return this.#vfs.readBytes(this.#fileOf(id));
  }

  /** Reference for an object already in the store, re-derived from its bytes. */
  async describe(id: string): Promise<ImageRef> {
    const cached = this.#refs.get(id);
    if (cached !== undefined) return cached;
    const data = await this.read(id);
    const mediaType = mediaTypeOfBuffer(data);
    if (mediaType === undefined) throw new Error("不支持的图片格式（只接受 PNG / JPEG / GIF / WebP）");
    const dims = dimensionsOf(data, mediaType);
    if (dims === undefined || dims.width <= 0 || dims.height <= 0) throw new Error("读不出图片尺寸（文件可能损坏）");
    const ref: ImageRef = { id, mediaType, bytes: data.length, width: dims.width, height: dims.height };
    this.#refs.set(id, ref);
    return ref;
  }

  /** Data URL for rendering; empty string when the object is missing. */
  async dataUrl(id: string): Promise<string> {
    const cached = this.#urls.get(id);
    if (cached !== undefined) return cached;
    try {
      const data = await this.read(id);
      const mediaType = mediaTypeOfBuffer(data) ?? "application/octet-stream";
      const url = `data:${mediaType};base64,${toBase64(data)}`;
      this.#urls.set(id, url);
      return url;
    } catch {
      return "";
    }
  }
}
