import type { Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { MetadataDatabase } from "../storage/types.ts";
import type { AppEnv } from "./middleware.ts";
import type { Principal } from "./credentials.ts";
import { sessionCondition } from "./accounts.ts";
import type { WebPrincipal } from "./session.ts";
import type { Resource } from "../dav/store.ts";

export type AccessGuard = { sql: string; values: unknown[] };
export function credentialGuard(principal: Principal): AccessGuard {
  return {
    sql: "EXISTS(SELECT 1 FROM dav_credential_access ca WHERE ca.id=? AND ca.user_id=? AND ca.scope=? AND ca.permission=?)",
    values: [principal.id, principal.userId, principal.scope, principal.permission],
  };
}
export type DirectoryAccess = {
  ownerId: string;
  rootId: string;
  rootPath: string;
  permission: "read" | "write";
  grantId: string | null;
};
export const visibleRootSql = `SELECT r.id AS rootId,r.user_id AS ownerId,r.path AS rootPath,'write' AS permission,NULL AS grantId,u.username AS ownerName FROM dav_resources r JOIN users u ON u.id=r.user_id WHERE r.path='/' AND (?='admin' OR r.user_id=?) UNION ALL SELECT r.id,r.user_id,r.path,g.permission,g.id,NULL FROM directory_grants g JOIN dav_resources r ON r.id=g.resource_id AND r.kind='directory' WHERE ?='user' AND g.user_id=? AND g.revoked_at IS NULL AND r.user_id<>?`;
export async function visibleRoots(db: MetadataDatabase, actor: WebPrincipal) {
  const { results } = await db
    .prepare(visibleRootSql + " ORDER BY rootId LIMIT 501")
    .bind(actor.role, actor.id, actor.role, actor.id, actor.id)
    .all<DirectoryAccess & { ownerName: string | null }>();
  return results;
}
export async function resolveResource(
  c: Context<AppEnv>,
  id: string,
  write = false,
): Promise<{ resource: Resource; access: DirectoryAccess } | null> {
  const actor = c.get("webPrincipal"),
    db = getRuntime(c).db;
  const resource = await db
    .prepare("SELECT * FROM dav_resources WHERE id=?")
    .bind(id)
    .first<Resource>();
  if (!resource) return null;
  if (actor.role === "admin" || actor.id === resource.user_id) {
    const root = await db
      .prepare("SELECT id FROM dav_resources WHERE user_id=? AND path='/'")
      .bind(resource.user_id)
      .first<string>("id");
    return root
      ? {
          resource,
          access: {
            ownerId: resource.user_id,
            rootId: root,
            rootPath: "/",
            permission: "write",
            grantId: null,
          },
        }
      : null;
  }
  const access = await db
    .prepare(
      "SELECT r.user_id AS ownerId,r.id AS rootId,r.path AS rootPath,g.permission,g.id AS grantId FROM directory_grants g JOIN dav_resources r ON r.id=g.resource_id AND r.kind='directory' JOIN dav_resources target ON target.id=? AND target.user_id=r.user_id WHERE g.user_id=? AND g.revoked_at IS NULL AND (r.path='/' OR target.path=r.path OR substr(target.path,1,length(r.path)+1)=r.path||'/') AND (?=0 OR g.permission='write') ORDER BY CASE g.permission WHEN 'write' THEN 0 ELSE 1 END,length(r.path) DESC,g.id LIMIT 1",
    )
    .bind(id, actor.id, write ? 1 : 0)
    .first<DirectoryAccess>();
  // The target snapshot and grant path can change between the two statements.
  // Reload the resource with the guard in the same query before returning it.
  if (!access) return null;
  const guard = resourceGuard(c, access, write);
  const fresh = await db
    .prepare(
      "SELECT * FROM dav_resources WHERE id=? AND user_id=? AND (?='/' OR path=? OR substr(path,1,length(?)+1)=?||'/') AND " +
        guard.sql,
    )
    .bind(
      id,
      access.ownerId,
      access.rootPath,
      access.rootPath,
      access.rootPath,
      access.rootPath,
      ...guard.values,
    )
    .first<Resource>();
  return fresh ? { resource: fresh, access } : null;
}
export function resourceGuard(
  c: Context<AppEnv>,
  access: DirectoryAccess,
  write = false,
): AccessGuard {
  const actor = c.get("webPrincipal"),
    base = sessionCondition(c, actor.role === "admin");
  const root =
    "EXISTS(SELECT 1 FROM dav_resources aroot WHERE aroot.id=? AND aroot.user_id=? AND aroot.path=? AND aroot.kind='directory')";
  const values: unknown[] = [...base.binds, access.rootId, access.ownerId, access.rootPath];
  if (access.grantId) {
    return {
      sql:
        base.sql +
        " AND " +
        root +
        " AND EXISTS(SELECT 1 FROM directory_grants ag WHERE ag.id=? AND ag.user_id=? AND ag.resource_id=? AND ag.revoked_at IS NULL AND (?=0 OR ag.permission='write'))",
      values: [...values, access.grantId, actor.id, access.rootId, write ? 1 : 0],
    };
  }
  if (actor.role !== "admin" && access.ownerId !== actor.id) return { sql: "0=1", values: [] };
  return { sql: base.sql + " AND " + root, values };
}
