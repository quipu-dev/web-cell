/** Byte-level text classification and lossless-for-edit text encoding. */

/** Text files above this size are not loaded into the editor. */
export const EDIT_LIMIT_BYTES = 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const BOM = [0xef, 0xbb, 0xbf];

function hasBom(bytes) {
  return bytes.length >= 3 && bytes[0] === BOM[0] && bytes[1] === BOM[1] && bytes[2] === BOM[2];
}

function detectEol(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (code === 10) {
      lf += 1;
    }
  }
  return crlf > 0 && lf === 0 && cr === 0 ? "crlf" : "lf";
}

/** Editor text is always LF; the original line-ending style lives in metadata. */
export function normalizeEditorText(text) {
  return String(text).replace(/\r\n?/g, "\n");
}

/**
 * Classify a file from its size and (when within the limit) all of its bytes.
 * Extension and MIME type are deliberately not inputs.
 */
export function classifyBytes(size, bytes) {
  if (size > EDIT_LIMIT_BYTES || bytes.length > EDIT_LIMIT_BYTES) return { kind: "oversize" };
  if (bytes.includes(0)) return { kind: "binary" };
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { kind: "binary" };
  }
  const bom = hasBom(bytes);
  const eol = detectEol(text);
  return { kind: "text", text: normalizeEditorText(text), bom, eol };
}

/** Encode editor text back with the recorded BOM and line-ending style. */
export function encodeText(text, { bom = false, eol = "lf" } = {}) {
  let value = normalizeEditorText(text);
  if (eol === "crlf") value = value.replace(/\n/g, "\r\n");
  const body = encoder.encode(value);
  if (!bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set(BOM, 0);
  out.set(body, 3);
  return out;
}

/** Identify the four raster formats used by read_image; everything else is null. */
export function imageMime(bytes) {
  const at = (index) => bytes[index] ?? -1;
  if (
    at(0) === 0x89 &&
    at(1) === 0x50 &&
    at(2) === 0x4e &&
    at(3) === 0x47 &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return "image/png";
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (
    at(0) === 0x47 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x38 &&
    (at(4) === 0x37 || at(4) === 0x39) &&
    at(5) === 0x61
  ) {
    return "image/gif";
  }
  if (
    at(0) === 0x52 &&
    at(1) === 0x49 &&
    at(2) === 0x46 &&
    at(3) === 0x46 &&
    at(8) === 0x57 &&
    at(9) === 0x45 &&
    at(10) === 0x42 &&
    at(11) === 0x50
  ) {
    return "image/webp";
  }
  return null;
}
