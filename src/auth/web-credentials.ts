import { Hono, type Context } from "hono";
import type { AppEnv } from "./middleware.ts";
import { mintSecret, secretHash } from "./credentials.ts";
import { normalizePath } from "./paths.ts";
import { readObject } from "./admin.ts";
import { requireWebSession, requireWebAdmin } from "./session.ts";
import { sessionCondition, pageLimit } from "./accounts.ts";

type Credential = {
  id: string;
  userId: string;
  scope: string;
  label: string;
  permission: "read" | "write";
  createdAt: string;
  revokedAt: string | null;
};
const COLUMNS =
  "id,user_id AS userId,scope_path AS scope,label,permission,created_at AS createdAt,revoked_at AS revokedAt";
async function list(c: Context<AppEnv>, userId: string) {
  const user = await c.env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
  if (!user) return c.json({ error: "User not found" }, 404);
  const limit = pageLimit(c.req.query("limit")),
    cursor = c.req.query("cursor") ?? "";
  if (!limit || cursor.length > 128) return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await c.env.DB.prepare(
    "SELECT " +
      COLUMNS +
      " FROM credentials WHERE user_id=? AND permission IN ('read','write') AND id>? ORDER BY id LIMIT ?",
  )
    .bind(userId, cursor, limit + 1)
    .all<Credential>();
  return c.json({
    credentials: results.slice(0, limit),
    nextCursor: results.length > limit ? results[limit - 1].id : null,
  });
}
async function create(c: Context<AppEnv>, userId: string, admin: boolean) {
  const body = await readObject(c);
  if (
    !body ||
    typeof body.label !== "string" ||
    !body.label.trim() ||
    body.label.length > 120 ||
    (body.permission !== "read" && body.permission !== "write") ||
    typeof body.scope !== "string"
  )
    return c.json({ error: "Invalid credential" }, 400);
  let scope: string;
  try {
    scope = normalizePath(body.scope);
    if (scope.length > 2048) throw Error("too long");
  } catch {
    return c.json({ error: "Invalid scope" }, 400);
  }
  const user = await c.env.DB.prepare("SELECT id FROM users WHERE id=? AND disabled_at IS NULL")
    .bind(userId)
    .first();
  if (!user) return c.json({ error: "Active user not found" }, 404);
  const id = crypto.randomUUID(),
    secret = mintSecret(),
    guard = sessionCondition(c, admin);
  // The authorization and existence of the target directory are checked again
  // in the insert statement. RYA-9 extends this resolver to directory grants.
  const result = await c.env.DB.prepare(
    "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) SELECT ?,id,?,?,?,? FROM users WHERE id=? AND disabled_at IS NULL AND EXISTS(SELECT 1 FROM dav_resources WHERE user_id=? AND path=? AND kind='directory') AND " +
      guard.sql +
      " RETURNING " +
      COLUMNS,
  )
    .bind(
      id,
      body.label.trim(),
      await secretHash(secret),
      scope,
      body.permission,
      userId,
      userId,
      scope,
      ...guard.binds,
    )
    .first<Credential>();
  if (!result) return c.json({ error: "Scope directory not found or account changed" }, 404);
  return c.json({ credential: { ...result, secret } }, 201);
}
async function revoke(c: Context<AppEnv>, userId: string, id: string, admin: boolean) {
  const guard = sessionCondition(c, admin);
  const found = await c.env.DB.prepare(
    "UPDATE credentials SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP) WHERE id=? AND user_id=? AND permission IN ('read','write') AND " +
      guard.sql +
      " RETURNING id",
  )
    .bind(id, userId, ...guard.binds)
    .first();
  return found ? c.body(null, 204) : c.json({ error: "Credential not found" }, 404);
}
export const personalCredentials = new Hono<AppEnv>();
personalCredentials.use("*", requireWebSession);
personalCredentials.get("/credentials", (c) => list(c, c.get("webPrincipal").id));
personalCredentials.post("/credentials", (c) => create(c, c.get("webPrincipal").id, false));
personalCredentials.delete("/credentials/:id", (c) =>
  revoke(c, c.get("webPrincipal").id, c.req.param("id"), false),
);
personalCredentials.get("/connection-info", async (c) => {
  const actor = c.get("webPrincipal");
  const id = c.req.query("credentialId");
  const credential = id
    ? await c.env.DB.prepare(
        "SELECT " +
          COLUMNS +
          " FROM credentials WHERE id=? AND user_id=? AND revoked_at IS NULL AND permission IN ('read','write')",
      )
        .bind(id, actor.id)
        .first<Credential>()
    : null;
  if (id && !credential) return c.json({ error: "Credential not found" }, 404);
  const scope = credential?.scope ?? "/";
  const path = scope === "/" ? "/" : scope.split("/").map(encodeURIComponent).join("/") + "/";
  return c.json({
    url: new URL("/dav" + path, c.req.url).href,
    username: actor.username,
    scope,
    permission: credential?.permission ?? null,
    credentialId: credential?.id ?? null,
    authentication: "basic",
    password: "Use the device password issued when creating a credential",
  });
});
export const adminCredentials = new Hono<AppEnv>();
adminCredentials.use("*", requireWebSession, requireWebAdmin);
adminCredentials.get("/users/:id/credentials", (c) => list(c, c.req.param("id")));
adminCredentials.post("/users/:id/credentials", (c) => create(c, c.req.param("id"), true));
adminCredentials.delete("/users/:id/credentials/:credentialId", (c) =>
  revoke(c, c.req.param("id"), c.req.param("credentialId"), true),
);
