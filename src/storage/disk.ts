import { randomUUID } from "node:crypto";
import { constants, mkdirSync, realpathSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { pipeUploadStream } from "../dav/upload.ts";
import {
  ObjectInsufficientStorageError,
  type ObjectGetOptions,
  type ObjectPutOptions,
  type ObjectStorage,
  type ObjectStreamPutOptions,
  type StoredObject,
  type StoredObjectMeta,
} from "./types.ts";

const READ_CHUNK_SIZE = 64 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export class DiskPathError extends Error {
  constructor(message = "Invalid storage path") {
    super(message);
    this.name = "DiskPathError";
  }
}

export interface DiskObjectStorageOptions {
  filesDir: string;
  tempDir?: string;
  /** Optional low-level write hook used by fault-injection tests (e.g. ENOSPC). */
  writeChunkHook?: (handle: FileHandle, chunk: Uint8Array) => Promise<void>;
  /** Optional rename hook used by tests to simulate cross-device EXDEV fallback. */
  renameHook?: (from: string, to: string) => Promise<void>;
}

export interface DiskObjectStorage extends ObjectStorage {
  readonly filesDir: string;
  readonly tempDir: string;
  cleanStaleTempFiles(): Promise<number>;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isDiskFull(error: unknown): boolean {
  return isErrno(error, "ENOSPC") || isErrno(error, "EDQUOT");
}

function parseKeySegments(key: string): string[] {
  if (typeof key !== "string" || key.length === 0 || key.length > 512) {
    throw new DiskPathError("Invalid object key length");
  }
  if (key.includes("\0") || key.includes("\\") || key.startsWith("/") || key.endsWith("/")) {
    throw new DiskPathError("Invalid object key format");
  }
  const segments = key.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new DiskPathError("Path traversal segment rejected");
  }
  if (segments[0] === ".tmp" || segments[0] === ".meta" || segments[0] === ".stage") {
    throw new DiskPathError("Reserved storage prefix rejected");
  }
  return segments;
}

async function ensureSafeDirectory(path: string, create: boolean): Promise<boolean> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DiskPathError("Unsafe directory in storage path");
    }
    return true;
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    if (!create) return false;
    try {
      await mkdir(path, { mode: 0o700 });
      return true;
    } catch (mkdirError) {
      if (!isErrno(mkdirError, "EEXIST")) throw mkdirError;
      const st = await lstat(path);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new DiskPathError("Unsafe directory in storage path");
      }
      return true;
    }
  }
}

async function resolveSafeTarget(
  baseReal: string,
  segments: string[],
  createDirs: boolean,
): Promise<string | null> {
  let current = baseReal;
  for (const segment of segments.slice(0, -1)) {
    const next = join(current, segment);
    if (!next.startsWith(baseReal + sep)) throw new DiskPathError("Storage path escaped root");
    const exists = await ensureSafeDirectory(next, createDirs);
    if (!exists) return null;
    current = next;
  }
  const leafPath = join(current, segments.at(-1)!);
  if (!leafPath.startsWith(baseReal + sep)) throw new DiskPathError("Storage path escaped root");
  try {
    const st = await lstat(leafPath);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new DiskPathError("Unsafe target in storage path");
    }
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  return leafPath;
}

async function defaultWriteChunk(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("Short write to object storage");
    offset += bytesWritten;
  }
}

function toBytes(value: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

async function readMetaContentType(metaPath: string | null): Promise<string | null> {
  if (!metaPath) return null;
  let fh: FileHandle | null = null;
  try {
    fh = await open(metaPath, constants.O_RDONLY | NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > 4096) return null;
    const text = await readFile(fh, { encoding: "utf8" });
    const parsed = JSON.parse(text) as { contentType?: unknown };
    return typeof parsed.contentType === "string" ? parsed.contentType : null;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    if (isErrno(error, "ELOOP")) throw new DiskPathError("Symlink metadata rejected");
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function readWindow(
  filePath: string,
  offset: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const fh = await open(filePath, constants.O_RDONLY | NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new DiskPathError("Unsafe target in storage path");
    if (length <= 0 || offset >= st.size) return new Uint8Array(0);
    const clamped = Math.min(length, st.size - offset);
    const out = new Uint8Array(clamped);
    let readTotal = 0;
    while (readTotal < clamped) {
      const { bytesRead } = await fh.read(out, readTotal, clamped - readTotal, offset + readTotal);
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }
    return readTotal === clamped ? out : out.subarray(0, readTotal);
  } finally {
    await fh.close().catch(() => {});
  }
}

function streamWindow(
  filePath: string,
  offset: number,
  length: number,
): ReadableStream<Uint8Array> {
  if (length <= 0) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }
  let opening: Promise<FileHandle> | undefined;
  let position = offset;
  let remaining = length;
  let closed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await opening?.then((handle) => handle.close()).catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const first = !opening;
        opening ??= open(filePath, constants.O_RDONLY | NOFOLLOW);
        const fh = await opening;
        if (closed) return;
        if (first) {
          const st = await fh.stat();
          if (closed) return;
          if (!st.isFile()) throw new DiskPathError("Unsafe target in storage path");
          if (offset >= st.size) {
            await closeHandle();
            controller.close();
            return;
          }
          remaining = Math.min(remaining, st.size - offset);
        }
        if (remaining <= 0) {
          await closeHandle();
          controller.close();
          return;
        }
        const toRead = Math.min(READ_CHUNK_SIZE, remaining);
        const buf = new Uint8Array(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, position);
        if (closed) return;
        if (bytesRead <= 0) {
          await closeHandle();
          controller.close();
          return;
        }
        position += bytesRead;
        remaining -= bytesRead;
        controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        if (remaining <= 0) {
          await closeHandle();
          controller.close();
        }
      } catch (error) {
        await closeHandle();
        controller.error(error);
      }
    },
    async cancel() {
      await closeHandle();
    },
  });
}

export function createDiskObjectStorage(options: DiskObjectStorageOptions): DiskObjectStorage {
  const tempDir = options.tempDir ?? join(options.filesDir, ".tmp");
  mkdirSync(options.filesDir, { recursive: true, mode: 0o700 });
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(options.filesDir);
  const tempReal = realpathSync(tempDir);
  const writeChunk = options.writeChunkHook ?? defaultWriteChunk;
  const renameFile = options.renameHook ?? rename;

  const stageDir = join(rootReal, ".stage");

  async function cleanStaleTempFiles(): Promise<number> {
    const removed = await sweepUploads(tempReal);
    if (stageDir === tempReal || !(await ensureSafeDirectory(stageDir, false))) return removed;
    return removed + (await sweepUploads(stageDir));
  }

  async function sweepUploads(directory: string): Promise<number> {
    let removed = 0;
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.startsWith(".upload-") || !entry.endsWith(".tmp")) continue;
      const full = join(directory, entry);
      try {
        const st = await lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        await unlink(full);
        removed++;
      } catch {
        // Ignore entries removed concurrently.
      }
    }
    return removed;
  }

  async function atomicPublish(sourcePath: string, targetPath: string): Promise<void> {
    try {
      await renameFile(sourcePath, targetPath);
      return;
    } catch (error) {
      if (!isErrno(error, "EXDEV")) throw error;
    }
    // Keep partial copies on the object volume under a reserved, sweepable prefix.
    await ensureSafeDirectory(stageDir, true);
    const stagePath = join(stageDir, `.upload-${randomUUID()}.tmp`);
    let reader: FileHandle | null = null;
    let writer: FileHandle | null = null;
    let published = false;
    try {
      reader = await open(sourcePath, constants.O_RDONLY | NOFOLLOW);
      writer = await open(
        stagePath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW,
        0o600,
      );
      const buf = new Uint8Array(READ_CHUNK_SIZE);
      let position = 0;
      for (;;) {
        const { bytesRead } = await reader.read(buf, 0, READ_CHUNK_SIZE, position);
        if (bytesRead <= 0) break;
        await writeChunk(writer, bytesRead === READ_CHUNK_SIZE ? buf : buf.subarray(0, bytesRead));
        position += bytesRead;
      }
      await writer.datasync();
      await writer.close();
      writer = null;
      await reader.close();
      reader = null;
      await rename(stagePath, targetPath);
      published = true;
      await unlink(sourcePath).catch(() => {});
    } finally {
      await reader?.close().catch(() => {});
      await writer?.close().catch(() => {});
      if (!published) await unlink(stagePath).catch(() => {});
    }
  }

  function metaSegments(segments: string[]): string[] {
    return [".meta", ...segments.slice(0, -1), `${segments.at(-1)!}.json`];
  }

  async function writeMeta(segments: string[], contentType: string | null): Promise<void> {
    const metaPath = await resolveSafeTarget(rootReal, metaSegments(segments), true);
    if (!metaPath) return;
    const tmpMetaPath = join(tempReal, `.upload-${randomUUID()}.meta.tmp`);
    let fh: FileHandle | null = null;
    let published = false;
    try {
      fh = await open(
        tmpMetaPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW,
        0o600,
      );
      await writeChunk(fh, new TextEncoder().encode(JSON.stringify({ contentType })));
      await fh.datasync();
      await fh.close();
      fh = null;
      await atomicPublish(tmpMetaPath, metaPath);
      published = true;
    } finally {
      await fh?.close().catch(() => {});
      if (!published) await unlink(tmpMetaPath).catch(() => {});
    }
  }

  async function writeViaTempFile(
    key: string,
    writeBody: (handle: FileHandle) => Promise<number>,
    putOptions?: ObjectPutOptions,
  ): Promise<StoredObjectMeta> {
    const segments = parseKeySegments(key);
    const targetPath = await resolveSafeTarget(rootReal, segments, true);
    if (!targetPath) throw new DiskPathError("Failed to prepare storage target");
    const tmpPath = join(tempReal, `.upload-${randomUUID()}.tmp`);
    let fh: FileHandle | null = null;
    let closed = false;
    let published = false;
    try {
      fh = await open(
        tmpPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW,
        0o600,
      );
      const size = await writeBody(fh);
      await fh.datasync();
      await fh.close();
      closed = true;
      await writeMeta(segments, putOptions?.contentType ?? null);
      await atomicPublish(tmpPath, targetPath);
      published = true;
      return { size, contentType: putOptions?.contentType ?? null };
    } catch (error) {
      if (isDiskFull(error)) throw new ObjectInsufficientStorageError();
      throw error;
    } finally {
      if (fh && !closed) await fh.close().catch(() => {});
      if (!published) await unlink(tmpPath).catch(() => {});
    }
  }

  return {
    filesDir: rootReal,
    tempDir: tempReal,
    cleanStaleTempFiles,
    async put(
      key: string,
      value: Uint8Array | ArrayBuffer | string,
      putOptions?: ObjectPutOptions,
    ): Promise<StoredObjectMeta> {
      const bytes = toBytes(value);
      return writeViaTempFile(
        key,
        async (fh) => {
          if (bytes.byteLength > 0) await writeChunk(fh, bytes);
          return bytes.byteLength;
        },
        putOptions,
      );
    },
    canStreamKnownLength(): boolean {
      return true;
    },
    async putStream(
      key: string,
      stream: ReadableStream<Uint8Array>,
      length: number,
      putOptions?: ObjectPutOptions,
    ): Promise<StoredObjectMeta> {
      return writeViaTempFile(
        key,
        (fh) =>
          pipeUploadStream(stream, (chunk) => writeChunk(fh, chunk), {
            expectedLength: length,
          }),
        putOptions,
      );
    },
    async putUnboundedStream(
      key: string,
      stream: ReadableStream<Uint8Array> | null,
      putOptions?: ObjectStreamPutOptions,
    ): Promise<StoredObjectMeta> {
      return writeViaTempFile(
        key,
        (fh) =>
          pipeUploadStream(stream, (chunk) => writeChunk(fh, chunk), {
            expectedLength: putOptions?.expectedLength,
            maxBytes: putOptions?.maxBytes,
          }),
        putOptions,
      );
    },
    async head(key: string): Promise<StoredObjectMeta | null> {
      const segments = parseKeySegments(key);
      const targetPath = await resolveSafeTarget(rootReal, segments, false);
      if (!targetPath) return null;
      let size: number;
      try {
        const st = await lstat(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new DiskPathError("Unsafe target in storage path");
        }
        size = st.size;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
      }
      const metaPath = await resolveSafeTarget(rootReal, metaSegments(segments), false);
      const contentType = await readMetaContentType(metaPath);
      return { size, contentType };
    },
    async get(key: string, getOptions?: ObjectGetOptions): Promise<StoredObject | null> {
      const segments = parseKeySegments(key);
      const targetPath = await resolveSafeTarget(rootReal, segments, false);
      if (!targetPath) return null;
      let size: number;
      try {
        const st = await lstat(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new DiskPathError("Unsafe target in storage path");
        }
        size = st.size;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
      }
      const metaPath = await resolveSafeTarget(rootReal, metaSegments(segments), false);
      const contentType = await readMetaContentType(metaPath);
      const offset = getOptions?.range?.offset ?? 0;
      const length = getOptions?.range
        ? Math.max(0, Math.min(getOptions.range.length, size - offset))
        : size;
      return {
        size,
        contentType,
        get body(): ReadableStream<Uint8Array> {
          return streamWindow(targetPath, offset, length);
        },
        async arrayBuffer(): Promise<ArrayBuffer> {
          const bytes = await readWindow(targetPath, offset, length);
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      };
    },
    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        const segments = parseKeySegments(key);
        const targetPath = await resolveSafeTarget(rootReal, segments, false);
        if (targetPath) {
          await unlink(targetPath).catch((error: unknown) => {
            if (!isErrno(error, "ENOENT")) throw error;
          });
        }
        const metaPath = await resolveSafeTarget(rootReal, metaSegments(segments), false);
        if (metaPath) {
          await unlink(metaPath).catch((error: unknown) => {
            if (!isErrno(error, "ENOENT")) throw error;
          });
        }
      }
    },
    async probe(): Promise<void> {
      await access(rootReal, constants.R_OK | constants.W_OK);
      await access(tempReal, constants.R_OK | constants.W_OK);
    },
  };
}
