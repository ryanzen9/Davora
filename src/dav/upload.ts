import { DavError } from "./store.ts";

export const MAX_BUFFERED_UPLOAD = 64 * 1024 * 1024;
export const UPLOAD_LIMIT_BUFFERED = "upload_limit_buffered";
export const INVALID_CONTENT_LENGTH = "invalid_content_length";
export const CONTENT_LENGTH_MISMATCH = "content_length_mismatch";
export const BUFFERED_UPLOAD_MESSAGE =
  "Upload exceeds the 64 MiB buffered limit; use the web app or send Content-Length";

const INITIAL_BUFFER = 64 * 1024;
const supportsResizable = (() => {
  try {
    const buffer = new ArrayBuffer(1, { maxByteLength: 2 });
    return typeof buffer.resize === "function";
  } catch {
    return false;
  }
})();

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    await reader.cancel();
  } catch {
    /* The caller is already returning an error; cancellation is best effort. */
  }
}

// Buffer an upload without readBounded's chunk list plus second full-size copy.
// Declared lengths allocate once; unknown lengths grow geometrically from a small
// initial buffer up to maxBytes, so small files never reserve the full limit.
export async function readUploadBounded(
  request: Request,
  maxBytes: number,
  quotaAllowance: number | null,
  declared: number | null,
): Promise<Uint8Array<ArrayBuffer>> {
  if (declared !== null) {
    if (declared > maxBytes)
      throw new DavError(413, BUFFERED_UPLOAD_MESSAGE, UPLOAD_LIMIT_BUFFERED);
    if (quotaAllowance !== null && declared > quotaAllowance)
      throw new DavError(507, "Storage quota exceeded");
    const result = new Uint8Array(declared);
    const reader = request.body?.getReader();
    if (!reader) {
      if (declared === 0) return result;
      throw new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
    }
    let offset = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value.byteLength > declared - offset) {
          await cancelReader(reader);
          throw new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
        }
        result.set(chunk.value, offset);
        offset += chunk.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (offset !== declared)
      throw new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
    return result;
  }

  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  let resizable: ArrayBuffer | null = null;
  let buffer = new Uint8Array(0);
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      if (!value.byteLength) continue;
      total += value.byteLength;
      // A chunk that crosses both limits reports the size limit first.
      if (total > maxBytes) {
        await cancelReader(reader);
        throw new DavError(413, BUFFERED_UPLOAD_MESSAGE, UPLOAD_LIMIT_BUFFERED);
      }
      if (quotaAllowance !== null && total > quotaAllowance) {
        await cancelReader(reader);
        throw new DavError(507, "Storage quota exceeded");
      }
      if (total > buffer.length) {
        let capacity = buffer.length || Math.min(maxBytes, INITIAL_BUFFER);
        while (capacity < total) capacity = Math.min(maxBytes, capacity * 2);
        if (supportsResizable) {
          if (!resizable) resizable = new ArrayBuffer(capacity, { maxByteLength: maxBytes });
          else if (capacity > resizable.byteLength) resizable.resize(capacity);
          buffer = new Uint8Array(resizable);
        } else {
          const grown = new Uint8Array(capacity);
          grown.set(buffer.subarray(0, total - value.byteLength));
          buffer = grown;
        }
      }
      buffer.set(value, total - value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
  return total === 0 ? new Uint8Array(0) : buffer.subarray(0, total);
}
