import { Hono } from "hono";
import { admin } from "./auth/admin.ts";
import { web } from "./auth/web.ts";
import { requireDavAccess, type AppEnv } from "./auth/middleware.ts";
import { createCloudflareRuntime } from "./runtime/cloudflare.ts";
import { getRuntime } from "./runtime/context.ts";
import { runMaintenance } from "./runtime/maintenance.ts";
import { handleDav } from "./dav/handler.ts";
import { handleChanges } from "./dav/changes.ts";

export function createApp() {
  const app = new Hono<AppEnv>();

  app.get("/ping", (c) => c.text("pong"));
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
