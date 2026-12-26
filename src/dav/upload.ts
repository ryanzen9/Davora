import { ObjectQuotaExceededError, ObjectStreamLengthError } from "../storage/types.ts";
import { DavError } from "./store.ts";

export const MAX_BUFFERED_UPLOAD = 64 * 1024 * 1024;
// Same-isolate requests share Workers' 128 MB memory limit. Keep buffered upload
// capacity below that and leave headroom for the runtime, other requests, and
// allocator/resize overhead.
export const MAX_UPLOAD_BUFFER_BUDGET = 72 * 1024 * 1024;
export const UPLOAD_LIMIT_BUFFERED = "upload_limit_buffered";
export const UPLOAD_BUFFER_BUSY = "upload_buffer_busy";
export const INVALID_CONTENT_LENGTH = "invalid_content_length";
export const CONTENT_LENGTH_MISMATCH = "content_length_mismatch";
export const BUFFERED_UPLOAD_MESSAGE =
  "Upload exceeds the 64 MiB buffered limit; use the web app or send Content-Length";
export const UPLOAD_BUFFER_BUSY_MESSAGE = "Upload buffer is busy; retry shortly";

const INITIAL_BUFFER = 64 * 1024;
const DOUBLING_LIMIT = 4 * 1024 * 1024;
const LINEAR_GROWTH = 2 * 1024 * 1024;

export class UploadBufferBudget {
  #used = 0;
  readonly limit: number;
  constructor(limit = MAX_UPLOAD_BUFFER_BUDGET) {
    this.limit = limit;
  }
  get used() {
    return this.#used;
  }
  reserve(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return true;
    if (this.#used + bytes > this.limit) return false;
    this.#used += bytes;
    return true;
  }
  release(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    this.#used = Math.max(0, this.#used - bytes);
  }
}

export const isolateUploadBufferBudget = new UploadBufferBudget();

const bufferReleases = new WeakMap<Uint8Array, () => void>();

// The handler keeps the reservation until the R2 write and commit finish, then
// releases it here on every success, cancellation and error path.
export function releaseUploadBuffer(bytes: Uint8Array) {
  const release = bufferReleases.get(bytes);
  if (!release) return;
  bufferReleases.delete(bytes);
  release();
}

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

function nextCapacity(current: number, needed: number, maxBytes: number) {
  let capacity = current || Math.min(maxBytes, INITIAL_BUFFER);
  while (capacity < needed) {
    const increment = capacity < DOUBLING_LIMIT ? capacity : LINEAR_GROWTH;
    capacity = Math.min(maxBytes, capacity + increment);
  }
  return capacity;
}

export function uploadBufferBusy() {
  return new DavError(503, UPLOAD_BUFFER_BUSY_MESSAGE, UPLOAD_BUFFER_BUSY);
}

// Buffer an upload without readBounded's chunk list plus second full-size copy.
// Declared lengths allocate once; unknown lengths grow from a small initial buffer
// in bounded increments and reserve capacity against the isolate-wide budget.
export async function readUploadBounded(
  request: Request,
  maxBytes: number,
  quotaAllowance: number | null,
  declared: number | null,
  budget: UploadBufferBudget | null = null,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = request.body?.getReader();
  if (declared !== null) {
    if (declared > maxBytes)
      throw new DavError(413, BUFFERED_UPLOAD_MESSAGE, UPLOAD_LIMIT_BUFFERED);
    if (quotaAllowance !== null && declared > quotaAllowance)
      throw new DavError(507, "Storage quota exceeded");
    if (budget && !budget.reserve(declared)) throw uploadBufferBusy();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      budget?.release(declared);
    };
    let result: Uint8Array<ArrayBuffer>;
    try {
      try {
        result = new Uint8Array(declared);
      } catch {
        throw uploadBufferBusy();
      }
      if (!reader) {
        if (declared === 0) {
          if (budget) bufferReleases.set(result, release);
          return result;
        }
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
    } catch (error) {
      release();
      throw error;
    }
    if (budget) bufferReleases.set(result, release);
    return result;
  }

  if (!reader) return new Uint8Array(0);
  let resizable: ArrayBuffer | null = null;
  let buffer = new Uint8Array(0);
  let total = 0;
  let reserved = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (budget && reserved > 0) budget.release(reserved);
    reserved = 0;
  };
  const reserve = (capacity: number) => {
    const delta = capacity - reserved;
    if (delta <= 0) return true;
    if (budget && !budget.reserve(delta)) return false;
    reserved = capacity;
    return true;
  };
  let success = false;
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
        const capacity = nextCapacity(buffer.length, total, maxBytes);
        if (!reserve(capacity)) {
          await cancelReader(reader);
          throw uploadBufferBusy();
        }
        try {
          if (supportsResizable) {
            if (!resizable) resizable = new ArrayBuffer(capacity, { maxByteLength: maxBytes });
            else if (capacity > resizable.byteLength) resizable.resize(capacity);
            buffer = new Uint8Array(resizable);
          } else {
            const grown = new Uint8Array(capacity);
            grown.set(buffer.subarray(0, total - value.byteLength));
            buffer = grown;
          }
        } catch {
          await cancelReader(reader);
          throw uploadBufferBusy();
        }
      }
      buffer.set(value, total - value.byteLength);
    }
    success = true;
    const result = total === 0 ? new Uint8Array(0) : buffer.subarray(0, total);
    if (budget && reserved > 0) bufferReleases.set(result, release);
    return result;
  } finally {
    reader.releaseLock();
    if (!success) release();
  }
}

// Stream request bytes sequentially to a downstream sink so backpressure propagates
// from disk I/O all the way to the HTTP socket without buffering the whole upload.
export async function pipeUploadStream(
  body: ReadableStream<Uint8Array> | null,
  writeChunk: (chunk: Uint8Array) => Promise<void> | void,
  options: { expectedLength?: number | null; maxBytes?: number | null } = {},
): Promise<number> {
  const { expectedLength = null, maxBytes = null } = options;
  if (!body) {
    if (expectedLength !== null && expectedLength > 0) throw new ObjectStreamLengthError();
    return 0;
  }
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (expectedLength !== null && total > expectedLength) {
        await cancelReader(reader);
        throw new ObjectStreamLengthError();
      }
      if (maxBytes !== null && total > maxBytes) {
        await cancelReader(reader);
        throw new ObjectQuotaExceededError();
      }
      await writeChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (expectedLength !== null && total !== expectedLength) {
    throw new ObjectStreamLengthError();
  }
  return total;
}
