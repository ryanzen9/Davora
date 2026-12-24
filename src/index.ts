import { Hono } from "hono";
import { admin } from "./auth/admin.ts";
import { web } from "./auth/web.ts";
import { cleanupAuth } from "./auth/session.ts";
import { requireDavAccess, type AppEnv } from "./auth/middleware.ts";

import { handleDav } from "./dav/handler.ts";
import { handleChanges } from "./dav/changes.ts";
import { collectObjects } from "./dav/gc.ts";

const app = new Hono<AppEnv>();

app.get("/ping", (c) => c.text("pong"));
app.route("/api/admin", admin);
app.route("/api/v1", web);
app.get("/api/sync/changes", handleChanges);

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path === "/dav" || path.startsWith("/dav/")) return requireDavAccess(c, next);
  return next();
});

app.all("/dav", handleDav);
app.all("/dav/*", handleDav);
app.notFound((c) => c.json({ error: "Not found" }, 404));

export default Object.assign(app, {
  async scheduled(_event: ScheduledController, env: Env) {
    await collectObjects(env.DB, env.FILES);
    await cleanupAuth(env.DB);
  },
});
