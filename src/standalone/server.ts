import { existsSync, realpathSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { connectionIp } from "../runtime/proxy.ts";
import { createApp } from "../index.ts";
import type { CloudflareBindings } from "../runtime/cloudflare.ts";
import { runMaintenance as runSharedMaintenance } from "../runtime/maintenance.ts";
import { attachConnectionMeta, createStandaloneRuntime } from "../runtime/standalone.ts";
import { createDiskObjectStorage, type DiskObjectStorageOptions } from "../storage/disk.ts";
import { applySqliteMigrations, openSqliteDatabase } from "../storage/sqlite.ts";
import { assertDisjointPaths, isWorkerFirstPath, serveStaticOrSpa } from "./static.ts";

const EARLY_DRAIN_MAX_BYTES = 2 * 1024 * 1024;
const EARLY_DRAIN_TIMEOUT_MS = 200;

export interface StandaloneTlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
}

export interface StandaloneServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  filesDir?: string;
  tempDir?: string;
  staticDir?: string | null;
  migrationsDir?: string;
  migrationTarget?: number;
  adminToken?: string;
  trustProxy?: boolean;
  proxySecret?: string;
  tls?: StandaloneTlsOptions;
  maintenanceSchedule?: boolean;
  shutdownGraceMs?: number;
  writeChunkHook?: DiskObjectStorageOptions["writeChunkHook"];
  renameHook?: DiskObjectStorageOptions["renameHook"];
}

export interface StandaloneServer {
  readonly origin: string;
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly dbPath: string;
  readonly filesDir: string;
  readonly tempDir: string;
  runMaintenance(time?: number): Promise<{ collected: number }>;
  close(): Promise<void>;
}

export function msUntilNextUtcHour(hourUtc: number, nowMs = Date.now()): number {
  const now = new Date(nowMs);
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, 0, 0, 0),
  );
  if (next.getTime() <= nowMs) next.setUTCDate(next.getUTCDate() + 1);
  return Math.max(1000, next.getTime() - nowMs);
}

// Bridge IncomingMessage to a Web ReadableStream with socket backpressure.
// Crucially, cancel() pauses without destroying the socket so early 4xx/5xx
// responses (e.g. 413/507 on large streaming uploads) still reach the client.
function requestToWebStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let onData: ((chunk: Buffer) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((error: Error) => void) | null = null;
  let onClose: (() => void) | null = null;
  let finished = false;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (onData) req.off("data", onData);
    if (onEnd) req.off("end", onEnd);
    if (onError) req.off("error", onError);
    if (onClose) req.off("close", onClose);
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        req.pause();
        onData = (chunk: Buffer) => {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if ((controller.desiredSize ?? 1) <= 0) req.pause();
        };
        onEnd = () => {
          cleanup();
          controller.close();
        };
        onError = (error: Error) => {
          cleanup();
          controller.error(error);
        };
        onClose = () => {
          if (!req.complete && !finished) {
            cleanup();
            controller.error(new Error("Client disconnected before request completed"));
          }
        };
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("close", onClose);
      },
      pull() {
        if (!finished) req.resume();
      },
      cancel() {
        req.pause();
        cleanup();
      },
    },
    { highWaterMark: 4 },
  );
}

function buildWebRequest(req: IncomingMessage, tls: boolean, remoteAddress: string): Request {
  const protocol = tls ? "https:" : "http:";
  const host = req.headers.host || "127.0.0.1";
  const url = `${protocol}//${host}${req.url || "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = (req.method || "GET").toUpperCase();
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = requestToWebStream(req);
    init.duplex = "half";
  }
  const request = new Request(url, init);
  attachConnectionMeta(request, {
    remoteAddress,
    tls,
  });
  return request;
}

function applyResponseHeaders(res: ServerResponse, headers: Headers): void {
  const setCookies = headers.getSetCookie();
  if (setCookies.length > 0) res.setHeader("Set-Cookie", setCookies);
  headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    res.setHeader(key, value);
  });
}

// RFC 9112 §9.6: send a complete framed response before tearing down an
// unfinished upload socket so clients receive 413/507 instead of EPIPE.
async function sendEarlyResponseAndDrain(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  const payload = response.body ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
  applyResponseHeaders(res, response.headers);
  res.removeHeader("Transfer-Encoding");
  res.shouldKeepAlive = false;
  res.setHeader("Connection", "close");
  res.setHeader("Content-Length", String(payload.byteLength));
  res.writeHead(response.status);
  if (req.method !== "HEAD" && payload.byteLength > 0) res.write(payload);
  await new Promise<void>((resolve) => {
    let settled = false;
    let drained = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onData = (chunk: Buffer) => {
      drained += chunk.byteLength;
      if (drained > EARLY_DRAIN_MAX_BYTES) finish(true);
    };
    const onEnd = () => finish(false);
    const onClose = () => finish(false);
    const finish = (destroySocket: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      if (!res.writableEnded) res.end();
      if (destroySocket) req.socket?.destroy();
      resolve();
    };
    timer = setTimeout(() => finish(true), EARLY_DRAIN_TIMEOUT_MS);
    timer.unref();
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("close", onClose);
    req.resume();
  });
}

async function writeResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const method = (req.method || "GET").toUpperCase();
  const incompleteUpload = method !== "GET" && method !== "HEAD" && !req.complete;
  if (incompleteUpload) {
    await sendEarlyResponseAndDrain(req, res, response);
    return;
  }
  applyResponseHeaders(res, response.headers);
  res.writeHead(response.status);
  if (method === "HEAD" || !response.body) {
    res.end();
    return;
  }
  try {
    await pipeline(
      Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
      res,
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (
      code === "ERR_STREAM_PREMATURE_CLOSE" ||
      code === "ECONNRESET" ||
      code === "EPIPE" ||
      res.destroyed
    ) {
      return;
    }
    throw error;
  }
}

export async function createStandaloneServer(
  options: StandaloneServerOptions = {},
): Promise<StandaloneServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8787;
  const dbPath = options.dbPath ?? "./data/database/davora.sqlite";
  const filesDir = options.filesDir ?? "./data/files";
  const tempDir = options.tempDir ?? `${filesDir}/.tmp`;
  const staticDir = options.staticDir === undefined ? "./web/dist" : options.staticDir;
  const shutdownGraceMs = options.shutdownGraceMs ?? 5000;
  const tlsEnabled = Boolean(options.tls);

  const staticReal = staticDir && existsSync(staticDir) ? realpathSync(staticDir) : null;
  if (staticDir) {
    const dbFiles =
      dbPath === ":memory:"
        ? []
        : ["", "-wal", "-shm", "-journal"].map((suffix) => dbPath + suffix);
    assertDisjointPaths(staticDir, [...dbFiles, filesDir, tempDir]);
  }

  const diskFiles = createDiskObjectStorage({
    filesDir,
    tempDir,
    writeChunkHook: options.writeChunkHook,
    renameHook: options.renameHook,
  });

  const sqliteDb = openSqliteDatabase(dbPath);
  try {
    applySqliteMigrations(sqliteDb, {
      migrationsDir: options.migrationsDir,
      through: options.migrationTarget,
    });
    await diskFiles.cleanStaleTempFiles();
  } catch (error) {
    sqliteDb.close();
    throw error;
  }

  const runtime = createStandaloneRuntime({
    db: sqliteDb,
    files: diskFiles,
    adminToken: options.adminToken,
    trustProxy: !options.proxySecret && options.trustProxy,
  });
  const app = createApp();
  const activeRequests = new Set<Promise<void>>();
  let maintenancePromise: Promise<{ collected: number }> | null = null;
  let maintenanceTimer: ReturnType<typeof setTimeout> | null = null;
  let closing = false;
  let closed = false;

  const runMaintenance = async (time = Date.now()) => {
    if (maintenancePromise) return maintenancePromise;
    maintenancePromise = runSharedMaintenance(runtime.db, runtime.files, time).finally(() => {
      maintenancePromise = null;
    });
    return maintenancePromise;
  };

  const scheduleNextMaintenance = () => {
    if (options.maintenanceSchedule === false || closing) return;
    maintenanceTimer = setTimeout(() => {
      void runMaintenance()
        .catch(() => {
          // Keep daily maintenance resilient; retry on the next schedule.
        })
        .finally(scheduleNextMaintenance);
    }, msUntilNextUtcHour(3));
    maintenanceTimer.unref();
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const clientIp = connectionIp(req, options.proxySecret);
    if (!clientIp) {
      res.writeHead(403, { Connection: "close" }).end();
      return;
    }
    let response: Response;
    let request: Request | undefined;
    try {
      const rawPathname = (req.url || "/").split("?", 1)[0]!.split("#", 1)[0]!;
      request = buildWebRequest(req, tlsEnabled, clientIp);
      const pathname = new URL(request.url).pathname;
      if (staticReal && !isWorkerFirstPath(pathname)) {
        const staticResponse = await serveStaticOrSpa(staticReal, request.method, rawPathname);
        response =
          staticResponse ??
          (await app.fetch(request, { RUNTIME: runtime } as unknown as CloudflareBindings));
      } else {
        response = await app.fetch(request, { RUNTIME: runtime } as unknown as CloudflareBindings);
      }
    } catch {
      response = new Response(JSON.stringify({ error: "Service unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    // Detach the bridge before draining an unread upload, or it can pause the socket again.
    if (request?.body && !request.body.locked && !req.readableEnded) {
      await request.body.cancel().catch(() => {});
    }
    try {
      await writeResponse(req, res, response);
    } finally {
      // Covers disconnects, HEAD, and failures before pipeline owns the stream.
      if (response.body && !response.body.locked && !response.bodyUsed) {
        await response.body.cancel().catch(() => {});
      }
    }
  };

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const task = handleRequest(req, res)
      .catch(() => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(503, { "Content-Type": "text/plain" }).end("Service unavailable");
        } else {
          res.destroy();
        }
      })
      .finally(() => {
        activeRequests.delete(task);
      });
    activeRequests.add(task);
  };

  let server: http.Server | https.Server;
  try {
    server = options.tls
      ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, listener)
      : http.createServer(listener);

    // Bound idle connections without imposing a deadline on active uploads.
    server.requestTimeout = 0;
    server.setTimeout(300_000);

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    // Maintenance is only scheduled after listen succeeds.
    sqliteDb.close();
    throw error;
  }

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const originHost = host.includes(":") ? `[${host}]` : host;
  const origin = `${tlsEnabled ? "https" : "http"}://${originHost}:${boundPort}`;
  scheduleNextMaintenance();

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    closing = true;
    if (maintenanceTimer) {
      clearTimeout(maintenanceTimer);
      maintenanceTimer = null;
    }
    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();
    const pending: Promise<unknown>[] = [...activeRequests];
    if (maintenancePromise) pending.push(maintenancePromise);
    if (pending.length > 0) {
      await Promise.race([Promise.allSettled(pending), delay(shutdownGraceMs)]);
    }
    server.closeAllConnections?.();
    await Promise.race([serverClosed, delay(1000)]);
    await diskFiles.cleanStaleTempFiles();
    sqliteDb.close();
  };

  return {
    origin,
    host,
    port: boundPort,
    tls: tlsEnabled,
    dbPath,
    filesDir: diskFiles.filesDir,
    tempDir: diskFiles.tempDir,
    runMaintenance,
    close,
  };
}
