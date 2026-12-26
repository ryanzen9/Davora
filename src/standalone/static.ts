import { constants, existsSync, realpathSync } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_CHUNK_SIZE = 64 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

export function isWorkerFirstPath(pathname: string): boolean {
  return (
    pathname === "/ping" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/dav" ||
    pathname.startsWith("/dav/")
  );
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(current.slice(parent === sep ? parent.length : parent.length + 1));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return missing.length > 0 ? join(base, ...missing) : base;
}

export function assertDisjointPaths(staticDir: string, privatePaths: string[]): void {
  const staticReal = canonicalizePath(staticDir);
  for (const privatePath of privatePaths) {
    if (!privatePath) continue;
    const privReal = canonicalizePath(privatePath);
    if (
      privReal === staticReal ||
      privReal.startsWith(staticReal + sep) ||
      staticReal.startsWith(privReal + sep)
    ) {
      throw new Error(
        `Private storage path (${privatePath}) must not overlap with static directory (${staticDir})`,
      );
    }
  }
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function resolveNoSymlink(baseReal: string, segments: string[]): Promise<string | null> {
  let current = baseReal;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
    const next = join(current, segment);
    if (!next.startsWith(baseReal + sep)) return null;
    try {
      const st = await lstat(next);
      if (st.isSymbolicLink()) return null;
      current = next;
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
      throw error;
    }
  }
  return current;
}

async function respondFile(
  filePath: string,
  method: string,
  cacheControl: string,
): Promise<Response | null> {
  let fh: FileHandle | null = null;
  try {
    fh = await open(filePath, constants.O_RDONLY | NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      return null;
    }
    const headers = new Headers({
      "Content-Type": contentTypeFor(filePath),
      "Content-Length": String(st.size),
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    });
    if (method === "HEAD") {
      await fh.close().catch(() => {});
      return new Response(null, { status: 200, headers });
    }
    const handle = fh;
    let position = 0;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await handle.close().catch(() => {});
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const toRead = Math.min(READ_CHUNK_SIZE, st.size - position);
          if (toRead <= 0) {
            await close();
            controller.close();
            return;
          }
          const buf = new Uint8Array(toRead);
          const { bytesRead } = await handle.read(buf, 0, toRead, position);
          if (bytesRead <= 0) {
            await close();
            controller.close();
            return;
          }
          position += bytesRead;
          controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
          if (position >= st.size) {
            await close();
            controller.close();
          }
        } catch (error) {
          await close();
          controller.error(error);
        }
      },
      async cancel() {
        await close();
      },
    });
    const response = new Response(stream, { status: 200, headers });
    fh = null;
    return response;
  } catch (error) {
    await fh?.close().catch(() => {});
    if (isErrno(error, "ENOENT") || isErrno(error, "ELOOP") || isErrno(error, "EISDIR")) {
      return null;
    }
    throw error;
  }
}

export async function serveStaticOrSpa(
  staticReal: string,
  method: string,
  rawPathname: string,
): Promise<Response | null> {
  if (method !== "GET" && method !== "HEAD") return null;
  if (/%2f|%5c|%00/i.test(rawPathname)) return new Response("Not Found", { status: 404 });
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return new Response("Not Found", { status: 404 });
  }
  const segments = decoded.split("/").filter((part) => part.length > 0);
  if (segments.some((part) => part.startsWith("."))) {
    return new Response("Not Found", { status: 404 });
  }
  // Never serve dot-files or traverse through symlinks inside staticDir.
  if (segments.length > 0) {
    const candidate = await resolveNoSymlink(staticReal, segments);
    if (candidate) {
      const response = await respondFile(candidate, method, "public, max-age=300");
      if (response) return response;
    }
  }
  const indexPath = await resolveNoSymlink(staticReal, ["index.html"]);
  if (!indexPath) return null;
  return respondFile(indexPath, method, "no-cache");
}
