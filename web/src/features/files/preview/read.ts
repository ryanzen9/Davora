import { PreviewFailure } from "./errors";

export type BoundedRead = {
  bytes: Uint8Array;
  truncated: boolean;
  totalBytes: number;
};

/**
 * Read at most `limitBytes` from a response body. This is a second safety net
 * for servers that ignore Range and return 200 with the whole file.
 */
export async function readLimitedResponse(
  response: Response,
  options: {
    limitBytes: number;
    expectedSize?: number;
    onProgress?: (loaded: number, total: number) => void;
    signal?: AbortSignal;
  },
): Promise<BoundedRead> {
  const { limitBytes, expectedSize, onProgress, signal } = options;
  const contentRange = response.headers.get("Content-Range");
  const totalFromHeader = contentRange
    ? Number(/\/(\d+)$/.exec(contentRange)?.[1] ?? Number.NaN)
    : Number.NaN;
  const declaredTotal = Number.isFinite(totalFromHeader)
    ? totalFromHeader
    : (expectedSize ?? (Number(response.headers.get("Content-Length")) || 0));
  const knownSize = Math.max(declaredTotal, expectedSize ?? 0);
  const truncatedBySize = knownSize > limitBytes;
  const chunks: Uint8Array[] = [];
  let stored = 0;
  let received = 0;
  let exceeded = false;
  const report = () => onProgress?.(stored, Math.max(knownSize, received, stored));
  const reader = response.body?.getReader();
  if (!reader) {
    const raw = new Uint8Array(await response.arrayBuffer());
    const bounded = raw.length > limitBytes ? raw.slice(0, limitBytes) : raw;
    const truncated = truncatedBySize || raw.length > limitBytes;
    onProgress?.(bounded.length, Math.max(raw.length, knownSize));
    return { bytes: bounded, truncated, totalBytes: Math.max(raw.length, knownSize) };
  }
  report();
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      received += value.length;
      const room = limitBytes - stored;
      if (room > 0) {
        const take = value.length > room ? value.subarray(0, room) : value;
        chunks.push(take.slice());
        stored += take.length;
      }
      if (stored >= limitBytes) {
        if (value.length > room || received > limitBytes) exceeded = true;
        // Stop reading as soon as the cap is reached; never drain a huge body.
        if (truncatedBySize || exceeded) {
          report();
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      report();
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(stored);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  report();
  return {
    bytes,
    truncated: truncatedBySize || exceeded || received > limitBytes,
    totalBytes: Math.max(knownSize, received, stored),
  };
}

function trimIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  let i = end - 1;
  let continuation = 0;
  while (i >= 0 && (bytes[i]! & 0xc0) === 0x80 && continuation < 3) {
    i--;
    continuation++;
  }
  if (i < 0) return bytes;
  const lead = bytes[i]!;
  let needed = 1;
  if ((lead & 0x80) === 0) needed = 1;
  else if ((lead & 0xe0) === 0xc0) needed = 2;
  else if ((lead & 0xf0) === 0xe0) needed = 3;
  else if ((lead & 0xf8) === 0xf0) needed = 4;
  else return bytes;
  const available = end - i;
  if (available < needed) end = i;
  return bytes.subarray(0, end);
}

/** Decode UTF-8 strictly, trimming a split multibyte sequence only at a truncation boundary. */
export function decodeUtf8Preview(bytes: Uint8Array, truncated: boolean): string {
  if (
    bytes.length >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
  )
    throw new PreviewFailure("encoding");
  if (bytes.includes(0)) throw new PreviewFailure("encoding");
  const usable = truncated ? trimIncompleteUtf8(bytes) : bytes;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(usable);
  } catch {
    throw new PreviewFailure("encoding");
  }
}
