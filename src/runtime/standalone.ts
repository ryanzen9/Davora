import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";
import type { DavoraRuntime, RequestOriginInfo } from "./types.ts";

export interface StandaloneConnectionMeta {
  remoteAddress?: string;
  tls: boolean;
}

const connectionMeta = new WeakMap<Request, StandaloneConnectionMeta>();

export function attachConnectionMeta(request: Request, meta: StandaloneConnectionMeta): void {
  connectionMeta.set(request, meta);
}

const VALID_HOST = /^(?:[A-Za-z0-9.-]+(?::\d{1,5})?|\[[0-9A-Fa-f:]+\](?::\d{1,5})?)$/;

function parseForwardedProto(value: string | null): "http:" | "https:" | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim().toLowerCase();
  if (first === "https") return "https:";
  if (first === "http") return "http:";
  return null;
}

function parseForwardedHost(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  if (!first || !VALID_HOST.test(first)) return null;
  return first;
}

function parseClientIp(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(",")[0]?.trim();
  return first ? first : null;
}

export interface StandaloneRuntimeOptions {
  db: MetadataDatabase;
  files: ObjectStorage;
  adminToken?: string;
  trustProxy?: boolean;
}

export function createStandaloneRuntime(options: StandaloneRuntimeOptions): DavoraRuntime {
  const trustProxy = options.trustProxy === true;
  return {
    db: options.db,
    files: options.files,
    adminToken: options.adminToken,
    requestOrigin(request: Request): RequestOriginInfo {
      const rawUrl = new URL(request.url);
      const meta = connectionMeta.get(request);
      if (!trustProxy) {
        const secure = meta ? meta.tls : rawUrl.protocol === "https:";
        if (secure && rawUrl.protocol !== "https:") rawUrl.protocol = "https:";
        return {
          url: rawUrl,
          secure,
          clientIp: meta?.remoteAddress || "local",
        };
      }
      const proto = parseForwardedProto(request.headers.get("X-Forwarded-Proto"));
      const host = parseForwardedHost(request.headers.get("X-Forwarded-Host"));
      const effectiveUrl = new URL(rawUrl.href);
      if (proto) effectiveUrl.protocol = proto;
      else if (meta) effectiveUrl.protocol = meta.tls ? "https:" : "http:";
      if (host) {
        // A host without a port must not inherit the internal listener port.
        effectiveUrl.port = "";
        effectiveUrl.host = host;
      }
      const clientIp =
        parseClientIp(request.headers.get("X-Forwarded-For")) ?? (meta?.remoteAddress || "local");
      return {
        url: effectiveUrl,
        secure: effectiveUrl.protocol === "https:",
        clientIp,
      };
    },
  };
}
