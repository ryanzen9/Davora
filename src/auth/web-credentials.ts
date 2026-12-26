import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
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
  resourceId: string | null;
  grantId: string | null;
};
const COLUMNS =
  "id,user_id AS userId,scope_path AS scope,label,permission,created_at AS createdAt,revoked_at AS revokedAt,scope_resource_id AS resourceId,grant_id AS grantId";
async function list(c: Context<AppEnv>, userId: string) {
  const db = getRuntime(c).db;
  const user = await db.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
  if (!user) return c.json({ error: "User not found" }, 404);
  const limit = pageLimit(c.req.query("limit")),
    cursor = c.req.query("cursor") ?? "";
  if (!limit || cursor.length > 128) return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await db
    .prepare(
      "SELECT c.id,c.user_id AS userId,COALESCE(a.scope,c.scope_path) AS scope,c.label,COALESCE(a.permission,c.permission) AS permission,c.created_at AS createdAt,c.revoked_at AS revokedAt,c.scope_resource_id AS resourceId,c.grant_id AS grantId,a.id IS NOT NULL AS active FROM credentials c LEFT JOIN dav_credential_access a ON a.id=c.id WHERE c.user_id=? AND c.permission IN ('read','write') AND c.id>? ORDER BY c.id LIMIT ?",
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
    (typeof body.scope === "string") === (typeof body.resourceId === "string")
  )
    return c.json({ error: "Invalid credential: specify scope or resourceId" }, 400);
  const resourceId = typeof body.resourceId === "string" ? body.resourceId : null;
  let scope: string | null = null;
  if (typeof body.scope === "string") {
    try {
      scope = normalizePath(body.scope);
      if (scope.length > 2048) throw Error("too long");
    } catch {
      return c.json({ error: "Invalid scope" }, 400);
    }
  }
  const id = crypto.randomUUID(),
    secret = mintSecret(),
    guard = sessionCondition(c, admin);
  // Resolve the target directory and account permission in the same INSERT
  // transaction. A resource ID allows a granted cross-account directory.
  const result = await getRuntime(c)
    .db.prepare(
      `WITH eligible AS (
    SELECT r.id,r.path,NULL AS grant_id FROM dav_resources r WHERE r.user_id=? AND r.kind='directory' AND ((? IS NOT NULL AND r.id=?) OR (? IS NULL AND r.path=?))
    UNION ALL SELECT r.id,r.path,g.id FROM directory_grants g JOIN dav_resources gr ON gr.id=g.resource_id AND gr.kind='directory' JOIN dav_resources r ON r.id=? AND r.kind='directory' AND r.user_id=gr.user_id AND (gr.path='/' OR r.path=gr.path OR substr(r.path,1,length(gr.path)+1)=gr.path||'/') WHERE g.user_id=? AND g.revoked_at IS NULL AND (g.permission='write' OR ?='read')
    ) INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission,scope_resource_id,grant_id)
    SELECT ?,u.id,?,?,eligible.path,?,eligible.id,eligible.grant_id FROM eligible JOIN users u ON u.id=? AND u.disabled_at IS NULL WHERE ` +
        guard.sql +
        ` ORDER BY eligible.grant_id LIMIT 1 RETURNING ` +
        COLUMNS,
    )
    .bind(
      userId,
      resourceId,
      resourceId,
      resourceId,
      scope,
      resourceId,
      userId,
      body.permission,
      id,
      body.label.trim(),
      await secretHash(secret),
      body.permission,
      userId,
      ...guard.binds,
    )
    .first<Credential>();
  if (!result) return c.json({ error: "Scope directory not found or account changed" }, 404);
  return c.json({ credential: { ...result, secret } }, 201);
}
async function revoke(c: Context<AppEnv>, userId: string, id: string, admin: boolean) {
  const guard = sessionCondition(c, admin);
  const found = await getRuntime(c)
    .db.prepare(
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
  const runtime = getRuntime(c);
  const id = c.req.query("credentialId");
  const credential = id
    ? await runtime.db
        .prepare(
          "SELECT id,scope,permission FROM dav_credential_access WHERE id=? AND account_id=? AND permission IN ('read','write')",
        )
        .bind(id, actor.id)
        .first<Credential>()
    : null;
  if (id && !credential) return c.json({ error: "Credential not found" }, 404);
  const scope = credential?.scope ?? "/";
  const path = scope === "/" ? "/" : scope.split("/").map(encodeURIComponent).join("/") + "/";
  return c.json({
    url: new URL("/dav" + path, runtime.requestOrigin(c.req.raw).url).href,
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
