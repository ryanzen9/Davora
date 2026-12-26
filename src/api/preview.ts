import type { ObjectStorage } from "../storage/types.ts";

export type PreviewKind = "image" | "pdf" | "video" | "audio";
export type PreviewInfo = { kind: PreviewKind; mime: string };

export const IMAGE_PREVIEW_LIMIT = 30 * 1024 * 1024;
export const PDF_PREVIEW_LIMIT = 100 * 1024 * 1024;

type Detected = PreviewInfo & {
  extensions: readonly string[];
  declared: readonly string[];
};

function ascii(bytes: Uint8Array, offset: number, length: number) {
  if (offset + length > bytes.length) return "";
  let value = "";
  for (let i = 0; i < length; i++) value += String.fromCharCode(bytes[offset + i]!);
  return value;
}
function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0) {
  if (offset + signature.length > bytes.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false;
  return true;
}
function u32(bytes: Uint8Array, offset: number) {
  if (offset + 4 > bytes.length) return 0;
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}
function extensionOf(name: string) {
  const leaf = name.split("/").at(-1) ?? name;
  const index = leaf.lastIndexOf(".");
  return index > 0 ? leaf.slice(index + 1).toLowerCase() : "";
}
function normalizeMime(value: string | null | undefined) {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}

function isoBrands(bytes: Uint8Array) {
  if (ascii(bytes, 4, 4) !== "ftyp") return null;
  const declaredSize = u32(bytes, 0);
  const end = Math.min(bytes.length, Math.max(16, declaredSize));
  const brands = [ascii(bytes, 8, 4)];
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    const brand = ascii(bytes, offset, 4);
    if (brand.trim()) brands.push(brand);
  }
  return brands;
}

function detect(bytes: Uint8Array): Detected | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]))
    return {
      kind: "pdf",
      mime: "application/pdf",
      extensions: ["pdf"],
      declared: ["application/pdf"],
    };
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return {
      kind: "image",
      mime: "image/png",
      extensions: ["png"],
      declared: ["image/png", "image/x-png"],
    };
  if (startsWith(bytes, [0xff, 0xd8, 0xff]))
    return {
      kind: "image",
      mime: "image/jpeg",
      extensions: ["jpg", "jpeg"],
      declared: ["image/jpeg", "image/jpg", "image/pjpeg"],
    };
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")
    return { kind: "image", mime: "image/gif", extensions: ["gif"], declared: ["image/gif"] };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP")
    return { kind: "image", mime: "image/webp", extensions: ["webp"], declared: ["image/webp"] };
  if (bytes[0] === 0x42 && bytes[1] === 0x4d)
    return {
      kind: "image",
      mime: "image/bmp",
      extensions: ["bmp"],
      declared: ["image/bmp", "image/x-bmp", "image/x-ms-bmp"],
    };
  const brands = isoBrands(bytes);
  if (brands?.some((brand) => brand === "avif" || brand === "avis"))
    return { kind: "image", mime: "image/avif", extensions: ["avif"], declared: ["image/avif"] };
  if (brands) {
    const major = brands[0];
    if (major === "qt  ")
      return {
        kind: "video",
        mime: "video/quicktime",
        extensions: ["mov"],
        declared: ["video/quicktime", "video/mov"],
      };
    if (major === "M4A " || major === "M4B ")
      return {
        kind: "audio",
        mime: "audio/mp4",
        extensions: ["m4a"],
        declared: ["audio/mp4", "audio/x-m4a", "audio/m4a"],
      };
    return {
      kind: "video",
      mime: "video/mp4",
      extensions: ["mp4", "m4a"],
      declared: ["video/mp4", "audio/mp4", "audio/x-m4a", "audio/m4a"],
    };
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]))
    return {
      kind: "video",
      mime: "video/webm",
      extensions: ["webm"],
      declared: ["video/webm"],
    };
  if (ascii(bytes, 0, 4) === "OggS")
    return { kind: "audio", mime: "audio/ogg", extensions: ["ogg"], declared: ["audio/ogg"] };
  if (ascii(bytes, 0, 4) === "fLaC")
    return {
      kind: "audio",
      mime: "audio/flac",
      extensions: ["flac"],
      declared: ["audio/flac", "audio/x-flac"],
    };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE")
    return {
      kind: "audio",
      mime: "audio/wav",
      extensions: ["wav"],
      declared: ["audio/wav", "audio/wave", "audio/x-wav"],
    };
  if (
    ascii(bytes, 0, 3) === "ID3" ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0)
  )
    return {
      kind: "audio",
      mime: "audio/mpeg",
      extensions: ["mp3"],
      declared: ["audio/mpeg", "audio/mp3"],
    };
  return null;
}

/**
 * Returns a verified inline preview type only when the stored bytes, filename
 * extension and declared MIME agree. Conflicts and active formats (HTML, SVG,
 * JavaScript) safely degrade to unsupported instead of being served inline.
 */
export function detectPreview(
  resource: { name: string; contentType?: string | null },
  head: Uint8Array,
): PreviewInfo | null {
  const detected = detect(head);
  if (!detected) return null;
  const extension = extensionOf(resource.name);
  if (!detected.extensions.includes(extension)) return null;
  const declared = normalizeMime(resource.contentType);
  const generic = declared === "" || declared === "application/octet-stream";
  if (!generic && !detected.declared.includes(declared)) return null;
  // M4A files often use a generic ISO BMFF major brand; only accept them as
  // audio when the filename and declared type both identify M4A.
  if (detected.mime === "video/mp4" && extension === "m4a") {
    const m4aDeclared =
      generic || declared === "audio/mp4" || declared === "audio/x-m4a" || declared === "audio/m4a";
    if (!m4aDeclared) return null;
    return { kind: "audio", mime: "audio/mp4" };
  }
  if (extension === "mp4" && detected.mime === "video/mp4" && !generic && declared !== "video/mp4")
    return null;
  if (extension === "mp4" && detected.mime !== "video/mp4") return null;
  return { kind: detected.kind, mime: detected.mime };
}

export function previewLimit(kind: PreviewKind): number | null {
  if (kind === "image") return IMAGE_PREVIEW_LIMIT;
  if (kind === "pdf") return PDF_PREVIEW_LIMIT;
  return null;
}

export async function readPreviewHead(
  files: Pick<ObjectStorage, "get">,
  objectKey: string,
  size: number,
): Promise<Uint8Array | null> {
  if (size === 0) return new Uint8Array(0);
  try {
    const object = await files.get(objectKey, { range: { offset: 0, length: 512 } });
    if (!object) return null;
    return new Uint8Array(await object.arrayBuffer());
  } catch {
    return null;
  }
}
