import { Hono } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { AppEnv } from "./middleware.ts";
import { requireWebSession, requireWebAdmin } from "./session.ts";
import { readObject } from "./admin.ts";
import { sessionCondition, pageLimit } from "./accounts.ts";
import { visibleRoots } from "./resource-access.ts";
const grantColumns =
  "id,user_id AS userId,resource_id AS resourceId,permission,created_at AS createdAt,revoked_at AS revokedAt";
export const grants = new Hono<AppEnv>();
grants.use("*", requireWebSession, requireWebAdmin);
grants.get("/users/:id/grants", async (c) => {
  const id = c.req.param("id");
  const db = getRuntime(c).db;
  if (!(await db.prepare("SELECT id FROM users WHERE id=?").bind(id).first()))
    return c.json({ error: "User not found" }, 404);
  const limit = pageLimit(c.req.query("limit")),
    cursor = c.req.query("cursor") ?? "";
  if (!limit || cursor.length > 128) return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await db
    .prepare(
      "SELECT g.id,g.user_id AS userId,g.resource_id AS resourceId,g.permission,g.created_at AS createdAt,g.revoked_at AS revokedAt,r.user_id AS ownerId,r.path FROM directory_grants g LEFT JOIN dav_resources r ON r.id=g.resource_id WHERE g.user_id=? AND g.id>? ORDER BY g.id LIMIT ?",
    )
    .bind(id, cursor, limit + 1)
    .all<{ id: string }>();
  return c.json({
    grants: results.slice(0, limit),
    nextCursor: results.length > limit ? results[limit - 1].id : null,
  });
});
grants.post("/users/:id/grants", async (c) => {
  const body = await readObject(c),
    id = c.req.param("id");
  if (
    !body ||
    typeof body.resourceId !== "string" ||
    !body.resourceId ||
    (body.permission !== "read" && body.permission !== "write")
  )
    return c.json({ error: "Invalid grant" }, 400);
  const guard = sessionCondition(c, true);
  const db = getRuntime(c).db;
  const result = await db
    .prepare(
      "INSERT INTO directory_grants(id,user_id,resource_id,permission) SELECT ?,u.id,r.id,? FROM users u JOIN dav_resources r ON r.id=? AND r.kind='directory' AND r.user_id<>u.id WHERE u.id=? AND u.role='user' AND u.disabled_at IS NULL AND " +
        guard.sql +
        " ON CONFLICT(user_id,resource_id) WHERE revoked_at IS NULL DO NOTHING RETURNING " +
        grantColumns,
    )
    .bind(crypto.randomUUID(), body.permission, body.resourceId, id, ...guard.binds)
    .first();
  if (!result) {
    if (
      await db
        .prepare(
          "SELECT id FROM directory_grants WHERE user_id=? AND resource_id=? AND revoked_at IS NULL",
        )
        .bind(id, body.resourceId)
        .first()
    )
      return c.json({ error: "Grant already exists" }, 409);
    return c.json({ error: "Active user or target directory not found" }, 404);
  }
  return c.json({ grant: result }, 201);
});
grants.patch("/users/:id/grants/:grantId", async (c) => {
  const body = await readObject(c);
  if (!body || (body.permission !== "read" && body.permission !== "write"))
    return c.json({ error: "Invalid permission" }, 400);
  const guard = sessionCondition(c, true);
  const result = await getRuntime(c)
    .db.prepare(
      "UPDATE directory_grants SET permission=? WHERE id=? AND user_id=? AND revoked_at IS NULL AND " +
        guard.sql +
        " RETURNING " +
        grantColumns,
    )
    .bind(body.permission, c.req.param("grantId"), c.req.param("id"), ...guard.binds)
    .first();
  return result ? c.json({ grant: result }) : c.json({ error: "Grant not found" }, 404);
});
grants.delete("/users/:id/grants/:grantId", async (c) => {
  const guard = sessionCondition(c, true);
  const result = await getRuntime(c)
    .db.prepare(
      "UPDATE directory_grants SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP) WHERE id=? AND user_id=? AND " +
        guard.sql +
        " RETURNING id",
    )
    .bind(c.req.param("grantId"), c.req.param("id"), ...guard.binds)
    .first();
  return result ? c.body(null, 204) : c.json({ error: "Grant not found" }, 404);
});
export const roots = new Hono<AppEnv>();
roots.get("/resources/roots", requireWebSession, async (c) => {
  const rows = await visibleRoots(getRuntime(c).db, c.get("webPrincipal"));
  if (rows.length > 500) return c.json({ error: "Root listing limit exceeded" }, 507);
  return c.json({
    roots: rows.map((r) => ({
      id: r.rootId,
      name: r.ownerName ?? (r.rootPath.split("/").pop() || "Shared root"),
      kind: "directory",
      permission: r.permission,
      grantId: r.grantId,
    })),
  });
});
