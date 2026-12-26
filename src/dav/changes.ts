import type { Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import { credentialGuard } from "../auth/resource-access.ts";
import { authenticateBasic } from "../auth/credentials.ts";
import type { AppEnv } from "../auth/middleware.ts";
import { normalizePath, withinScope } from "../auth/paths.ts";
import { DavError, Store } from "./store.ts";

type Change = {
  cursor: string;
  resource_id: string;
  path: string;
  kind: "file" | "directory";
  action: "create" | "update" | "delete" | "move-from" | "move-to";
  version: string;
  modified_at: string;
  changed_at: string;
};

// Match a normalized directory boundary using binary path comparisons, never LIKE
// (which would treat percent/underscore as wildcards and fold ASCII case).
function scopeFilter(scope: string) {
  return scope === "/"
    ? { sql: "1=1", values: [] }
    : { sql: "(path=? OR (path>=? AND path<?))", values: [scope, scope + "/", scope + "0"] };
}

export async function readChanges(
  store: Store,
  scope: string,
  cursor: string | null,
  limit: number,
) {
  const filter = scopeFilter(scope);
  let after = 0;
  if (cursor !== null) {
    if (!/^[a-f0-9]{32}$/.test(cursor)) throw new DavError(410, "Invalid or expired cursor");
    const row = await store
      .statement(
        "SELECT sequence FROM dav_changes WHERE user_id=? AND cursor=? AND " +
          filter.sql +
          store.guardSql,
        store.user,
        cursor,
        ...filter.values,
        ...store.guardValues,
      )
      .first<{ sequence: number }>();
    if (!row) throw new DavError(410, "Invalid or expired cursor");
    after = row.sequence;
  }
  const { results } = await store
    .statement(
      "SELECT cursor,resource_id,path,kind,action,version,modified_at,changed_at FROM dav_changes WHERE user_id=? AND sequence>? AND " +
        filter.sql +
        store.guardSql +
        " ORDER BY sequence LIMIT ?",
      store.user,
      after,
      ...filter.values,
      ...store.guardValues,
      limit + 1,
    )
    .all<Change>();
  const page = results.slice(0, limit);
  return {
    changes: page.map((r) => ({
      resourceId: r.resource_id,
      path: r.path,
      kind: r.kind,
      action: r.action,
      deleted: r.action === "delete" || r.action === "move-from",
      etag: '"' + r.version + '"',
      modifiedAt: r.modified_at,
      changedAt: r.changed_at,
    })),
    // Only return a random cursor from a visible event, not a global sequence or
    // even a high-water mark which would leak activity outside the credential scope.
    nextCursor: page.at(-1)?.cursor ?? cursor,
    hasMore: results.length > limit,
  };
}

export async function handleChanges(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  c.header("Vary", "Authorization");
  const runtime = getRuntime(c);
  if (!runtime.requestOrigin(c.req.raw).secure) return c.json({ error: "HTTPS required" }, 400);
  try {
    const principal = await authenticateBasic(runtime.db, c.req.header("Authorization"));
    if (!principal) {
      c.header("WWW-Authenticate", 'Basic realm="Davora", charset="UTF-8"');
      return c.json({ error: "Unauthorized" }, 401);
    }
    // Cross-account history needs a separate grant-aware retention/visibility model.
    if (principal.grantId)
      return c.json({ error: "Change history unavailable for shared directories" }, 403);
    let scope: string;
    try {
      scope = normalizePath(c.req.query("path") ?? principal.scope);
      if (
        scope.length > 2048 ||
        scope.split("/").length > 65 ||
        scope.split("/").some((s) => new TextEncoder().encode(s).length > 255)
      )
        throw new Error("Path too long");
    } catch {
      return c.json({ error: "Invalid path" }, 400);
    }
    if (!withinScope(scope, principal.scope)) return c.json({ error: "Forbidden" }, 403);
    const rawLimit = c.req.query("limit") ?? "100";
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200)
      return c.json({ error: "limit must be 1-200" }, 400);
    // Initial reads work for users who have not used /dav yet.
    const store = new Store(runtime.db, principal.userId, credentialGuard(principal));
    await store.checkAccess();
    await store.initialize();
    return c.json(await readChanges(store, scope, c.req.query("cursor") ?? null, Number(rawLimit)));
  } catch (error) {
    if (error instanceof DavError)
      return new Response(JSON.stringify({ error: error.message }), {
        status: error.status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
          Vary: "Authorization",
        },
      });
    return c.json({ error: "Change history unavailable" }, 503);
  }
}
