import { Hono } from "hono";
import { admin } from "./auth/admin.ts";
import { requireDavAccess, type AppEnv } from "./auth/middleware.ts";

const app = new Hono<AppEnv>();

app.get("/ping", (c) => c.text("pong"));
app.route("/api/admin", admin);

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path === "/dav" || path.startsWith("/dav/")) return requireDavAccess(c, next);
  return next();
});

app.all("/dav", (c) => c.json({ error: "WebDAV operations not implemented" }, 501));
app.all("/dav/*", (c) => c.json({ error: "WebDAV operations not implemented" }, 501));
app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
