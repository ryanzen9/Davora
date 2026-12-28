import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { AppEnv } from "../auth/middleware.ts";
import { requireWebAdmin, requireWebSession } from "../auth/session.ts";
import { pageLimit, sessionCondition } from "../auth/accounts.ts";
import { readObject } from "../auth/admin.ts";
import { runMaintenance } from "../runtime/maintenance.ts";

type Ctx = Context<AppEnv>;
async function usage(c: Ctx, id: string) {
  const row = await getRuntime(c)
    .db.prepare(
      "SELECT u.id AS userId,u.quota_bytes AS quotaBytes,z.used_bytes AS usedBytes,z.file_count AS fileCount FROM users u JOIN dav_usage z ON z.user_id=u.id WHERE u.id=?",
    )
    .bind(id)
    .first<{ userId: string; quotaBytes: number | null; usedBytes: number; fileCount: number }>();
  return row
    ? c.json({
        usage: {
          ...row,
          remainingBytes:
            row.quotaBytes === null ? null : Math.max(0, row.quotaBytes - row.usedBytes),
        },
      })
    : c.json({ error: "User not found" }, 404);
}
export const systemAdmin = new Hono<AppEnv>();
systemAdmin.use("*", requireWebSession, requireWebAdmin);
systemAdmin.get("/users/:id/usage", (c) => usage(c, c.req.param("id")));
systemAdmin.patch("/users/:id/quota", async (c) => {
  const body = await readObject(c);
  if (
    !body ||
    !(
      body.quotaBytes === null ||
      (typeof body.quotaBytes === "number" &&
        Number.isSafeInteger(body.quotaBytes) &&
        body.quotaBytes >= 0)
    )
  )
    return c.json({ error: "Invalid quotaBytes (nonnegative integer or null)" }, 400);
  const guard = sessionCondition(c, true);
  const result = await getRuntime(c)
    .db.prepare("UPDATE users SET quota_bytes=? WHERE id=? AND " + guard.sql + " RETURNING id")
    .bind(body.quotaBytes, c.req.param("id"), ...guard.binds)
    .first();
  return result
    ? usage(c, c.req.param("id"))
    : c.json({ error: "User not found or session changed" }, 404);
});
systemAdmin.get("/system/status", async (c) => {
  const runtime = getRuntime(c);
  let dbStatus = "ok",
    r2Status = "ok";
  let totals: unknown = null;
  const checks = await Promise.allSettled([
    runtime.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM users WHERE disabled_at IS NULL) AS activeUsers,(SELECT COUNT(*) FROM instance_setup) AS initialized,COALESCE(SUM(used_bytes),0) AS usedBytes,COALESCE(SUM(file_count),0) AS fileCount FROM dav_usage",
      )
      .first(),
    runtime.files.probe(),
  ]);
  if (checks[0].status === "fulfilled" && checks[0].value) totals = checks[0].value;
  else dbStatus = "unavailable";
  if (checks[1].status !== "fulfilled") r2Status = "unavailable";
  const healthy = dbStatus === "ok" && r2Status === "ok";
  return c.json(
    {
      status: healthy ? "ok" : "degraded",
      apiVersion: "v1",
      storage: { metadata: dbStatus, content: r2Status },
      totals,
    },
    healthy ? 200 : 503,
  );
});
systemAdmin.get("/audit", async (c) => {
  const limit = pageLimit(c.req.query("limit")),
    raw = c.req.query("cursor");
  if (
    !limit ||
    (raw !== undefined &&
      (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1))
  )
    return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await getRuntime(c)
    .db.prepare(
      "SELECT id,kind,actor_id AS actorId,subject_type AS subjectType,subject_id AS subjectId,subject_user_id AS subjectUserId,created_at AS createdAt FROM audit_events WHERE id<? ORDER BY id DESC LIMIT ?",
    )
    .bind(raw === undefined ? Number.MAX_SAFE_INTEGER : Number(raw), limit + 1)
    .all<{ id: number }>();
  return c.json({
    events: results.slice(0, limit),
    nextCursor: results.length > limit ? String(results[limit - 1].id) : null,
  });
});
systemAdmin.post("/system/maintenance", async (c) => {
  const runtime = getRuntime(c);
  let body: Record<string, unknown> | null = null;
  if (c.req.raw.body !== null) {
    body = await readObject(c);
    if (!body) return c.json({ error: "Invalid maintenance request" }, 400);
  }
  let time = Date.now();
  if (body && body.asOf !== undefined) {
    const parsed = typeof body.asOf === "number" ? body.asOf : Date.parse(String(body.asOf));
    if (!Number.isFinite(parsed) || parsed < 0)
      return c.json({ error: "Invalid asOf timestamp" }, 400);
    time = parsed;
  }
  const result = await runMaintenance(runtime.db, runtime.files, time);
  const actor = c.get("webPrincipal");
  await runtime.db
    .prepare(
      "INSERT INTO audit_events(kind,actor_id,subject_type,subject_id,subject_user_id) VALUES('system.maintenance_run',?,'system',?,?)",
    )
    .bind(actor.id, new Date(time).toISOString(), actor.id)
    .run();
  return c.json({ collected: result.collected, at: new Date(time).toISOString() });
});
export const systemPersonal = new Hono<AppEnv>();
systemPersonal.get("/usage", requireWebSession, (c) => usage(c, c.get("webPrincipal").id));
