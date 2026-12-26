import { createD1Database, createR2ObjectStorage } from "../storage/cloudflare.ts";
import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";
import type { DavoraRuntime, RequestOriginInfo } from "./types.ts";

export type CloudflareBindings = Env & {
  DAVORA_ADMIN_TOKEN?: string;
  RUNTIME?: DavoraRuntime;
};

export function cloudflareRequestOrigin(request: Request): RequestOriginInfo {
  const url = new URL(request.url);
  return {
    url,
    secure: url.protocol === "https:",
    clientIp: request.headers.get("CF-Connecting-IP") ?? "local",
  };
}

export function createCloudflareRuntime(env?: Partial<CloudflareBindings>): DavoraRuntime {
  if (env?.RUNTIME) return env.RUNTIME;
  return {
    db: env?.DB ? createD1Database(env.DB) : (undefined as unknown as MetadataDatabase),
    files: env?.FILES ? createR2ObjectStorage(env.FILES) : (undefined as unknown as ObjectStorage),
    adminToken: env?.DAVORA_ADMIN_TOKEN,
    requestOrigin: cloudflareRequestOrigin,
  };
}
