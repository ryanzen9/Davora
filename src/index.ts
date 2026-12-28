import { Hono } from "hono";
import { admin } from "./auth/admin.ts";
import { web } from "./auth/web.ts";
import { requireDavAccess, type AppEnv } from "./auth/middleware.ts";
import { createCloudflareRuntime } from "./runtime/cloudflare.ts";
import { getRuntime } from "./runtime/context.ts";
import { runMaintenance } from "./runtime/maintenance.ts";
import { handleDav } from "./dav/handler.ts";
import { handleChanges } from "./dav/changes.ts";
import { writesPaused } from "./migration/state.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PROPFIND", "REPORT"]);

export function createApp() {
  const app = new Hono<AppEnv>();

  // A migration freeze pauses every application mutation while export/import
  // reads or replaces the instance. Migration admin endpoints stay reachable
  // through their own session-authenticated routes, as do login/logout.
  app.use("*", async (c, next) => {
    if (SAFE_METHODS.has(c.req.method.toUpperCase())) return next();
    const runtime = getRuntime(c);
    const path = runtime.requestOrigin(c.req.raw).url.pathname;
    if (
      path.startsWith("/api/v1/admin/migration/") ||
      path === "/api/v1/auth/login" ||
      path === "/api/v1/auth/logout" ||
      !(path.startsWith("/api/") || path === "/dav" || path.startsWith("/dav/"))
    )
      return next();
    const freeze = await writesPaused(runtime.db);
    if (freeze)
      return c.json({ error: "Writes are paused for migration", code: "migration_frozen" }, 423);
    return next();
  });

  app.get("/ping", (c) => c.text("pong"));
  app.get("/api/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const { db, files } = getRuntime(c);
      await Promise.all([
        db.prepare("SELECT 1 FROM instance_setup LIMIT 1").first(),
        files.probe(),
      ]);
      return c.text("ready");
    } catch {
      return c.text("unavailable", 503);
    }
  });
  app.route("/api/admin", admin);
  app.route("/api/v1", web);
  app.get("/api/sync/changes", handleChanges);

  app.use("*", async (c, next) => {
    const path = getRuntime(c).requestOrigin(c.req.raw).url.pathname;
    if (path === "/dav" || path.startsWith("/dav/")) return requireDavAccess(c, next);
    return next();
  });

  app.all("/dav", handleDav);
  app.all("/dav/*", handleDav);
  app.notFound((c) => c.json({ error: "Not found" }, 404));
  return app;
}

export const app = createApp();

export default Object.assign(app, {
  async scheduled(_event: ScheduledController, env: Env) {
    const runtime = createCloudflareRuntime(env);
    await runMaintenance(runtime.db, runtime.files);
  },
});
