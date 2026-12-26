import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { AppEnv } from "./middleware.ts";
import { validUsername } from "./credentials.ts";
import { hashPassword, validPassword } from "./passwords.ts";
import { readObject } from "./admin.ts";
import { requireWebSession, requireWebAdmin } from "./session.ts";

const USER_COLUMNS = "id,username,role,created_at AS createdAt,disabled_at AS disabledAt";
export function pageLimit(value: string | undefined, max = 100): number | null {
  if (value === undefined) return 50;
  if (!/^\d+$/.test(value)) return null;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= max ? limit : null;
}
export function sessionCondition(c: Context<AppEnv>, admin = false) {
  const actor = c.get("webPrincipal");
  return {
    sql:
      "EXISTS(SELECT 1 FROM web_sessions s JOIN users a ON a.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND s.auth_version=a.auth_version AND a.disabled_at IS NULL" +
      (admin ? " AND a.role='admin'" : "") +
      ")",
    binds: [actor.sessionHash, Date.now()] as const,
  };
}
export const accounts = new Hono<AppEnv>();
accounts.use("*", requireWebSession, requireWebAdmin);
accounts.get("/users", async (c) => {
  const limit = pageLimit(c.req.query("limit"));
  const cursor = c.req.query("cursor") ?? "";
  if (!limit || (cursor && !validUsername(cursor)))
    return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await getRuntime(c)
    .db.prepare("SELECT " + USER_COLUMNS + " FROM users WHERE username>? ORDER BY username LIMIT ?")
    .bind(cursor, limit + 1)
    .all<{ username: string }>();
  return c.json({
    users: results.slice(0, limit),
    nextCursor: results.length > limit ? results[limit - 1].username : null,
  });
});
accounts.post("/users", async (c) => {
  const body = await readObject(c);
  if (
    !body ||
    !validUsername(body.username) ||
    !validPassword(body.password) ||
    (body.role !== undefined && body.role !== "user")
  )
    return c.json({ error: "Invalid username, password or role" }, 400);
  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(body.password);
  const guard = sessionCondition(c, true);
  const db = getRuntime(c).db;
  const result = await db
    .prepare(
      "INSERT INTO users(id,username,role,password_hash) SELECT ?,?,'user',? WHERE " +
        guard.sql +
        " ON CONFLICT(username) DO NOTHING RETURNING " +
        USER_COLUMNS,
    )
    .bind(id, body.username, passwordHash, ...guard.binds)
    .first();
  if (!result) {
    if (await db.prepare("SELECT id FROM users WHERE username=?").bind(body.username).first())
      return c.json({ error: "Username already exists" }, 409);
    return c.json({ error: "Session no longer authorized" }, 401);
  }
  return c.json({ user: result }, 201);
});
accounts.get("/users/:id", async (c) => {
  const user = await getRuntime(c)
    .db.prepare("SELECT " + USER_COLUMNS + " FROM users WHERE id=?")
    .bind(c.req.param("id"))
    .first();
  return user ? c.json({ user }) : c.json({ error: "User not found" }, 404);
});
accounts.patch("/users/:id", async (c) => {
  const body = await readObject(c);
  if (
    !body ||
    typeof body.disabled !== "boolean" ||
    Object.keys(body).some((key) => key !== "disabled")
  )
    return c.json({ error: "Invalid disabled flag" }, 400);
  const id = c.req.param("id");
  const guard = sessionCondition(c, true);
  const db = getRuntime(c).db;
  const result = await db
    .prepare(
      "UPDATE users SET disabled_at=? WHERE id=? AND (role<>'admin' OR ?=0 OR EXISTS(SELECT 1 FROM users WHERE role='admin' AND disabled_at IS NULL AND id<>?)) AND " +
        guard.sql +
        " RETURNING " +
        USER_COLUMNS,
    )
    .bind(
      body.disabled ? new Date().toISOString() : null,
      id,
      body.disabled ? 1 : 0,
      id,
      ...guard.binds,
    )
    .first();
  if (result) return c.json({ user: result });
  if (await db.prepare("SELECT id FROM users WHERE id=?").bind(id).first())
    return c.json({ error: "Cannot change account status" }, 409);
  return c.json({ error: "User not found" }, 404);
});
accounts.post("/users/:id/reset-password", async (c) => {
  const body = await readObject(c);
  if (!body || !validPassword(body.password)) return c.json({ error: "Invalid password" }, 400);
  const id = c.req.param("id");
  // Admin password changes require the user's current password; do not let an
  // admin session reset another admin's credential or the current admin silently.
  const db = getRuntime(c).db;
  const target = await db
    .prepare("SELECT role FROM users WHERE id=?")
    .bind(id)
    .first<{ role: string }>();
  if (!target) return c.json({ error: "User not found" }, 404);
  if (target.role !== "user")
    return c.json({ error: "Use personal password change for administrator" }, 403);
  const hash = await hashPassword(body.password);
  const guard = sessionCondition(c, true);
  const result = await db
    .prepare(
      "UPDATE users SET password_hash=?,auth_version=auth_version+1 WHERE id=? AND role='user' AND " +
        guard.sql +
        " RETURNING id",
    )
    .bind(hash, id, ...guard.binds)
    .first();
  if (!result) return c.json({ error: "Account or session changed" }, 409);
  return c.body(null, 204);
});
