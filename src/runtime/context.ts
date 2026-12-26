import type { Context } from "hono";
import type { AppEnv } from "../auth/middleware.ts";
import { createCloudflareRuntime } from "./cloudflare.ts";
import type { DavoraRuntime } from "./types.ts";

export function getRuntime(c: Context<AppEnv>): DavoraRuntime {
  const existing = c.get("runtime");
  if (existing) return existing;
  const runtime = createCloudflareRuntime(c.env);
  c.set("runtime", runtime);
  return runtime;
}
