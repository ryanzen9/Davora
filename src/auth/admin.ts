import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import {
  mintSecret,
  secretHash,
  validPermission,
  validUsername,
  type Administrator,
  type Permission,
} from "./credentials.ts";
import { normalizePath, withinScope } from "./paths.ts";
import { requireAdministrator, type AppEnv } from "./middleware.ts";

type AdminContext = Context<AppEnv>;
type CredentialRecord = {
  id: string;
  userId: string;
  label: string;
  scope: string;
  permission: Permission;
  createdAt: string;
  revokedAt: string | null;
  grantId: string | null;
  scopeResourceId: string | null;
  effectiveScope: string | null;
};
const CREDENTIAL_COLUMNS =
  "c.id, c.user_id AS userId, c.label, COALESCE(a.scope,c.scope_path) AS scope, c.permission, c.created_at AS createdAt, c.revoked_at AS revokedAt, c.grant_id AS grantId,c.scope_resource_id AS scopeResourceId,a.scope AS effectiveScope";

function canManage(
  admin: Administrator,
  userId: string,
  scope: string,
  permission: Permission,
): boolean {
  return (
    admin.kind === "root" ||
    (admin.principal.userId === userId &&
      permission !== "manage" &&
      withinScope(scope, admin.principal.scope))
  );
}

export async function readObject(c: AdminContext): Promise<Record<string, unknown> | null> {
  const maxBytes = 8192;
  if (Number(c.req.header("Content-Length") ?? 0) > maxBytes) return null;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let input = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      input += decoder.decode(chunk.value, { stream: true });
    }
    input += decoder.decode();
    const body: unknown = JSON.parse(input);
    if (typeof body !== "object" || !body || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export const admin = new Hono<AppEnv>();
admin.use("*", requireAdministrator);
admin.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  return next();
});

admin.get("/users", async (c) => {
  if (c.get("administrator").kind !== "root") return c.json({ error: "Forbidden" }, 403);
  const { results } = await getRuntime(c)
    .db.prepare(
      "SELECT id, username, created_at AS createdAt, disabled_at AS disabledAt FROM users ORDER BY created_at, id",
    )
    .all();
  return c.json({ users: results });
});

admin.post("/users", async (c) => {
  if (c.get("administrator").kind !== "root") return c.json({ error: "Forbidden" }, 403);
  const body = await readObject(c);
  if (!body || !validUsername(body.username)) return c.json({ error: "Invalid username" }, 400);
  const id = crypto.randomUUID();
  const result = await getRuntime(c)
    .db.prepare(
      "INSERT INTO users(id, username) VALUES (?, ?) ON CONFLICT(username) DO NOTHING RETURNING id",
    )
    .bind(id, body.username)
    .first();
  if (!result) return c.json({ error: "Username already exists" }, 409);
  return c.json({ id, username: body.username }, 201);
});

admin.patch("/users/:userId", async (c) => {
  if (c.get("administrator").kind !== "root") return c.json({ error: "Forbidden" }, 403);
  const body = await readObject(c);
  if (!body || typeof body.disabled !== "boolean")
    return c.json({ error: "Invalid disabled flag" }, 400);
  const db = getRuntime(c).db;
  const result = await db
    .prepare(
      "UPDATE users SET disabled_at = ? WHERE id = ? AND (role <> 'admin' OR ? = 0 OR EXISTS (SELECT 1 FROM users WHERE role='admin' AND disabled_at IS NULL AND id<>?)) RETURNING id",
    )
    .bind(
      body.disabled ? new Date().toISOString() : null,
      c.req.param("userId"),
      body.disabled ? 1 : 0,
      c.req.param("userId"),
    )
    .first();
  if (!result) {
    if (await db.prepare("SELECT id FROM users WHERE id=?").bind(c.req.param("userId")).first())
      return c.json({ error: "Cannot disable the last administrator" }, 409);
    return c.json({ error: "User not found" }, 404);
  }
  return c.json({ disabled: body.disabled });
});

admin.get("/users/:userId/credentials", async (c) => {
  const userId = c.req.param("userId");
  const administrator = c.get("administrator");
  if (administrator.kind !== "root" && administrator.principal.userId !== userId)
    return c.json({ error: "Forbidden" }, 403);
  const db = getRuntime(c).db;
  const user = await db.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first();
  if (!user) return c.json({ error: "User not found" }, 404);
  const { results } = await db
    .prepare(
      "SELECT " +
        CREDENTIAL_COLUMNS +
        " FROM credentials c LEFT JOIN dav_credential_access a ON a.id=c.id WHERE c.user_id = ? ORDER BY c.created_at, c.id",
    )
    .bind(userId)
    .all<CredentialRecord>();
  return c.json({
    credentials: results.filter(
      (record) =>
        (administrator.kind === "root" ||
          (!record.grantId && (!record.scopeResourceId || record.effectiveScope))) &&
        canManage(administrator, userId, record.scope, record.permission),
    ),
  });
});

admin.post("/users/:userId/credentials", async (c) => {
  const userId = c.req.param("userId");
  const body = await readObject(c);
  if (
    !body ||
    typeof body.label !== "string" ||
    body.label.trim().length === 0 ||
    body.label.length > 120 ||
    !validPermission(body.permission)
  ) {
    return c.json({ error: "Invalid credential" }, 400);
  }
  let scope: string;
  try {
    if (typeof body.scope !== "string") throw new Error("Missing scope");
    scope = normalizePath(body.scope);
  } catch {
    return c.json({ error: "Invalid scope" }, 400);
  }
  if (!canManage(c.get("administrator"), userId, scope, body.permission))
    return c.json({ error: "Forbidden" }, 403);
  const db = getRuntime(c).db;
  const user = await db
    .prepare("SELECT id FROM users WHERE id = ? AND disabled_at IS NULL")
    .bind(userId)
    .first();
  if (!user) return c.json({ error: "Active user not found" }, 404);
  const id = crypto.randomUUID();
  const secret = mintSecret();
  await db
    .prepare(
      "INSERT INTO credentials (id, user_id, label, secret_hash, scope_path, permission) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id, userId, body.label.trim(), await secretHash(secret), scope, body.permission)
    .run();
  return c.json(
    { id, userId, label: body.label.trim(), scope, permission: body.permission, secret },
    201,
  );
});

admin.delete("/users/:userId/credentials/:credentialId", async (c) => {
  const userId = c.req.param("userId");
  const administrator = c.get("administrator");
  if (administrator.kind !== "root" && administrator.principal.userId !== userId)
    return c.json({ error: "Forbidden" }, 403);
  const db = getRuntime(c).db;
  const credential = await db
    .prepare(
      "SELECT " +
        CREDENTIAL_COLUMNS +
        " FROM credentials c LEFT JOIN dav_credential_access a ON a.id=c.id WHERE c.id = ? AND c.user_id = ?",
    )
    .bind(c.req.param("credentialId"), userId)
    .first<CredentialRecord>();
  if (!credential) return c.json({ error: "Credential not found" }, 404);
  if (
    (administrator.kind !== "root" &&
      (credential.grantId || (credential.scopeResourceId && !credential.effectiveScope))) ||
    !canManage(administrator, userId, credential.scope, credential.permission)
  )
    return c.json({ error: "Forbidden" }, 403);
  await db
    .prepare(
      "UPDATE credentials SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP) WHERE id = ?",
    )
    .bind(credential.id)
    .run();
  return c.body(null, 204);
});
