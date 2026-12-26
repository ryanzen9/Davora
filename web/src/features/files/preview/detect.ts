import type { Resource } from "@/lib/api/types";
import type { PreviewKind, PreviewViewerKind } from "./types";

const GENERIC_MIMES = new Set(["", "application/octet-stream"]);

type ExtensionRule = {
  kind: PreviewViewerKind;
  mimes: readonly string[];
};

// Declared MIME types must agree with the filename extension. Generic upload
// types are accepted because WebDAV clients and some browsers omit them.
const EXTENSIONS: Record<string, ExtensionRule> = {
  jpg: { kind: "image", mimes: ["image/jpeg", "image/jpg", "image/pjpeg"] },
  jpeg: { kind: "image", mimes: ["image/jpeg", "image/jpg", "image/pjpeg"] },
  png: { kind: "image", mimes: ["image/png", "image/x-png"] },
  gif: { kind: "image", mimes: ["image/gif"] },
  webp: { kind: "image", mimes: ["image/webp"] },
  avif: { kind: "image", mimes: ["image/avif"] },
  bmp: { kind: "image", mimes: ["image/bmp", "image/x-bmp", "image/x-ms-bmp"] },
  pdf: { kind: "pdf", mimes: ["application/pdf"] },
  mp4: { kind: "video", mimes: ["video/mp4"] },
  webm: { kind: "video", mimes: ["video/webm"] },
  mov: { kind: "video", mimes: ["video/quicktime", "video/mov"] },
  mp3: { kind: "audio", mimes: ["audio/mpeg", "audio/mp3"] },
  wav: { kind: "audio", mimes: ["audio/wav", "audio/wave", "audio/x-wav"] },
  m4a: { kind: "audio", mimes: ["audio/mp4", "audio/x-m4a", "audio/m4a"] },
  ogg: { kind: "audio", mimes: ["audio/ogg"] },
  flac: { kind: "audio", mimes: ["audio/flac", "audio/x-flac"] },
  txt: { kind: "text", mimes: ["text/plain"] },
  log: { kind: "text", mimes: ["text/plain", "text/x-log"] },
  ini: { kind: "text", mimes: ["text/plain", "text/x-ini", "text/ini"] },
  conf: { kind: "text", mimes: ["text/plain", "text/x-conf", "text/conf"] },
  md: { kind: "markdown", mimes: ["text/markdown", "text/x-markdown", "text/plain"] },
  markdown: { kind: "markdown", mimes: ["text/markdown", "text/x-markdown", "text/plain"] },
};

export function extensionOf(name: string): string {
  const leaf = name.split("/").at(-1) ?? name;
  const index = leaf.lastIndexOf(".");
  return index > 0 ? leaf.slice(index + 1).toLowerCase() : "";
}

export function normalizeMime(value: string | null | undefined): string {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}

export function previewKind(
  resource: Pick<Resource, "kind" | "name" | "contentType">,
): PreviewKind {
  if (resource.kind !== "file") return "unsupported";
  const ext = extensionOf(resource.name);
  const rule = EXTENSIONS[ext];
  if (!rule) return "unsupported";
  const declared = normalizeMime(resource.contentType);
  if (!GENERIC_MIMES.has(declared) && !rule.mimes.includes(declared)) return "unsupported";
  return rule.kind;
}

function ascii(bytes: Uint8Array, offset: number, length: number) {
  if (offset + length > bytes.length) return "";
  let value = "";
  for (let i = 0; i < length; i++) value += String.fromCharCode(bytes[offset + i]!);
  return value;
}
function startsWith(bytes: Uint8Array, signature: readonly number[]) {
  if (bytes.length < signature.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[i] !== signature[i]) return false;
  return true;
}

/** Detect only raster image signatures; SVG/HTML/script bytes return null. */
export function imageSignatureMime(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (ascii(bytes, 4, 4) === "ftyp") {
    const declaredSize =
      bytes.length >= 4
        ? ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
        : 0;
    const end = Math.min(bytes.length, Math.max(16, declaredSize));
    for (let offset = 8; offset + 4 <= end; offset += 4) {
      const brand = ascii(bytes, offset, 4);
      if (brand === "avif" || brand === "avis") return "image/avif";
    }
  }
  return null;
}

const u16be = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u16le = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32be = (b: Uint8Array, o: number) =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u32le = (b: Uint8Array, o: number) =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

/** Read declared raster dimensions before decoding when the format exposes them cheaply. */
export function imageDimensionsFromBytes(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const mime = imageSignatureMime(bytes);
  if (mime === "image/png" && bytes.length >= 24)
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  if (mime === "image/gif" && bytes.length >= 10)
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  if (mime === "image/bmp" && bytes.length >= 26)
    return { width: u32le(bytes, 18), height: Math.abs(u32le(bytes, 22) | 0) };
  if (mime === "image/jpeg") {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = u16be(bytes, offset + 2);
      const isFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isFrame) {
        if (offset + 9 > bytes.length) return null;
        return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7) };
      }
      if (length < 2) return null;
      offset += 2 + length;
    }
    return null;
  }
  if (mime === "image/webp" && bytes.length >= 30) {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8X")
      return {
        width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
        height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
      };
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = u32le(bytes, 21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

export function expectedImageMime(kind: "image", resource: Pick<Resource, "name" | "contentType">) {
  const ext = extensionOf(resource.name);
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "avif") return "image/avif";
  if (ext === "bmp") return "image/bmp";
  const declared = normalizeMime(resource.contentType);
  return declared.startsWith("image/") ? declared : null;
}
