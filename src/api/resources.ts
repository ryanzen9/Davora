import { Hono, type Context } from "hono";
import { Buffer } from "node:buffer";
import type { AppEnv } from "../auth/middleware.ts";
import { requireWebSession } from "../auth/session.ts";
import { readObject } from "../auth/admin.ts";
import { pageLimit, sessionCondition } from "../auth/accounts.ts";
import {
  resourceGuard,
  resolveResource,
  visibleRootSql,
  type AccessGuard,
  type DirectoryAccess,
} from "../auth/resource-access.ts";
import { normalizePath } from "../auth/paths.ts";
import { handleDav } from "../dav/handler.ts";
import type { Resource } from "../dav/store.ts";

type Ctx = Context<AppEnv>;
type Resolved = { resource: Resource; access: DirectoryAccess };
type Sort = "name" | "size" | "modifiedAt";
type PageRow = Resource & {
  sortValue: string | number;
  ownerName?: string | null;
  permission?: "read" | "write";
  grantId?: string | null;
};
const SORT: Record<Sort, string> = { name: "nameKey", size: "size", modifiedAt: "modified_at" };
const leaf = (path: string) => path.split("/").at(-1) || "/";
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const url = (c: Ctx, path: string) => new URL("/dav" + encodePath(path), c.req.url).href;
const notFound = (c: Ctx) => c.json({ error: "Resource not found" }, 404);
function and(...guards: AccessGuard[]): AccessGuard {
  return {
    sql: guards.map((g) => "(" + g.sql + ")").join(" AND "),
    values: guards.flatMap((g) => g.values),
  };
}
function exact(target: Resource): AccessGuard {
  return {
    sql: "EXISTS(SELECT 1 FROM dav_resources exact WHERE exact.id=? AND exact.user_id=? AND exact.path=?)",
    values: [target.id, target.user_id, target.path],
  };
}
function accessGuard(c: Ctx, resolved: Resolved, write = false) {
  return and(resourceGuard(c, resolved.access, write), exact(resolved.resource));
}
async function resolve(c: Ctx, id: string, write = false): Promise<Resolved | null> {
  const found = await resolveResource(c, id, write);
  if (!found) return null;
  const guard = accessGuard(c, found, write);
  const fresh = await c.env.DB.prepare("SELECT * FROM dav_resources WHERE id=? AND " + guard.sql)
    .bind(id, ...guard.values)
    .first<Resource>();
  return fresh ? { ...found, resource: fresh } : null;
}
async function denied(c: Ctx, id: string) {
  return (await resolve(c, id)) ? c.json({ error: "Read-only resource" }, 403) : notFound(c);
}
async function ownerName(c: Ctx, owner: string) {
  if (c.get("webPrincipal").role !== "admin" && c.get("webPrincipal").id !== owner) return null;
  return c.env.DB.prepare("SELECT username FROM users WHERE id=?")
    .bind(owner)
    .first<string>("username");
}
function view(r: Resource, a: DirectoryAccess, name: string | null, admin: boolean) {
  const root = r.id === a.rootId;
  return {
    id: r.id,
    parentId: root ? null : r.parent_id,
    name: r.path === "/" ? (name ?? "Shared root") : leaf(r.path),
    path: admin
      ? "/" + (name ?? "space") + (r.path === "/" ? "" : r.path)
      : a.rootPath === "/"
        ? r.path
        : r.path.slice(a.rootPath.length) || "/",
    kind: r.kind,
    size: r.size,
    contentType: r.content_type,
    modifiedAt: r.modified_at,
    createdAt: r.created_at,
    etag: '"' + r.version + '"',
    permission: a.permission,
  };
}
function childPath(parent: Resource, name: unknown) {
  if (typeof name !== "string" || !name || name.includes("/")) return null;
  try {
    const normalized = normalizePath("/" + name);
    if (normalized === "/" || new TextEncoder().encode(normalized.slice(1)).length > 255)
      return null;
    return (parent.path === "/" ? "" : parent.path) + normalized;
  } catch {
    return null;
  }
}
function page(c: Ctx, parentId: string | null) {
  const limit = pageLimit(c.req.query("limit")),
    sort = c.req.query("sort") ?? "name",
    order = c.req.query("order") ?? "asc";
  if (!limit || !Object.hasOwn(SORT, sort) || (order !== "asc" && order !== "desc")) return null;
  let after: { id: string; value: string | number } | null = null;
  const raw = c.req.query("cursor");
  if (raw) {
    try {
      if (raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
      const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      if (
        v.parentId !== parentId ||
        v.sort !== sort ||
        v.order !== order ||
        typeof v.id !== "string" ||
        v.id.length > 128 ||
        (sort === "size"
          ? typeof v.value !== "number" || !Number.isSafeInteger(v.value)
          : typeof v.value !== "string")
      )
        return null;
      after = { id: v.id, value: v.value };
    } catch {
      return null;
    }
  }
  return { limit, sort: sort as Sort, order, parentId, after };
}
function pageSql(p: NonNullable<ReturnType<typeof page>>) {
  const column = SORT[p.sort],
    direction = p.order === "asc" ? "ASC" : "DESC",
    op = p.order === "asc" ? ">" : "<";
  return {
    where: p.after ? ` WHERE (${column}${op}? OR (${column}=? AND id${op}?))` : "",
    values: p.after ? [p.after.value, p.after.value, p.after.id] : [],
    order: ` ORDER BY ${column} ${direction},id ${direction} LIMIT ?`,
  };
}
function nextCursor(rows: PageRow[], p: NonNullable<ReturnType<typeof page>>) {
  const r = rows[p.limit - 1];
  return rows.length > p.limit && r
    ? Buffer.from(
        JSON.stringify({
          parentId: p.parentId,
          sort: p.sort,
          order: p.order,
          id: r.id,
          value: r.sortValue,
        }),
      ).toString("base64url")
    : null;
}
const sortSelect = (sort: Sort) => SORT[sort] + " AS sortValue";
async function breadcrumbs(c: Ctx, target: Resolved, n: string | null) {
  const { resource: r, access: a } = target,
    guard = accessGuard(c, target);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM dav_resources WHERE user_id=? AND kind='directory' AND (path=? OR path='/' OR substr(?,1,length(path)+1)=path||'/') AND (?='/' OR path=? OR substr(path,1,length(?)+1)=?||'/') AND " +
      guard.sql +
      " ORDER BY length(path)",
  )
    .bind(
      r.user_id,
      r.path,
      r.path,
      a.rootPath,
      a.rootPath,
      a.rootPath,
      a.rootPath,
      ...guard.values,
    )
    .all<Resource>();
  return results.map((x) => ({
    id: x.id,
    name: view(x, a, n, c.get("webPrincipal").role === "admin").name,
  }));
}

// Same process, same DAV handler and Store/CAS/lock/GC path, without a network
// request or synthetic device credential. Only explicitly checked resource IDs
// and session/grant guards can reach this adapter from the REST routes.
async function operation(
  c: Ctx,
  method: string,
  path: string,
  source: Resolved,
  guard: AccessGuard,
  options: { destination?: string; overwrite?: boolean; stream?: boolean; create?: boolean } = {},
) {
  const headers = new Headers();
  for (const key of [
    "Content-Type",
    "Content-Length",
    "Content-Range",
    "If-Match",
    "If-None-Match",
    "If-Unmodified-Since",
    "If-Modified-Since",
    "Range",
    "If-Range",
  ]) {
    const value = c.req.header(key);
    if (value !== undefined) headers.set(key, value);
  }
  if (!options.stream) {
    headers.delete("Content-Length");
    headers.delete("Content-Type");
  }
  if (options.create) headers.set("If-None-Match", "*");
  if (options.destination) {
    headers.set("Destination", url(c, options.destination));
    headers.set("Overwrite", options.overwrite ? "T" : "F");
  }
  const inner = new Hono<AppEnv>();
  inner.all("*", async (ctx) => {
    const actor = c.get("webPrincipal");
    ctx.set("principal", {
      id: "web-" + actor.sessionHash,
      userId: source.resource.user_id,
      accountId: actor.id,
      username: actor.username,
      label: "web",
      scope: source.access.rootPath,
      permission: source.access.permission,
      grantId: source.access.grantId,
    });
    ctx.set("resourcePath", path);
    ctx.set("operationGuard", guard);
    return handleDav(ctx);
  });
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (options.stream) {
    init.body = c.req.raw.body;
    init.duplex = "half";
  }
  const response = await inner.request(new Request(url(c, path), init), undefined, c.env);
  if (response.status >= 400) {
    const text = await response.text();
    const h = new Headers(response.headers);
    h.set("Content-Type", "application/json");
    h.set("Cache-Control", "no-store");
    h.delete("Content-Length");
    return new Response(JSON.stringify({ error: text || "File operation failed" }), {
      status: response.status,
      headers: h,
    });
  }
  const h = new Headers(response.headers);
  h.set("Cache-Control", "no-store");
  h.set("Vary", "Cookie");
  return new Response(response.body, { status: response.status, headers: h });
}
const requireMatch = (c: Ctx) =>
  c.req.header("If-Match") ? null : c.json({ error: "If-Match required" }, 428);
export const resources = new Hono<AppEnv>();
resources.use("*", requireWebSession);
resources.get("/resources", async (c) => {
  const parentId = c.req.query("parentId") ?? null,
    p = page(c, parentId);
  if (!p) return c.json({ error: "Invalid pagination or sorting" }, 400);
  const actor = c.get("webPrincipal"),
    ps = pageSql(p),
    db = c.env.DB,
    admin = actor.role === "admin";
  if (!parentId) {
    const guard = sessionCondition(c, admin);
    const { results } = await db
      .prepare(
        `WITH visible AS (${visibleRootSql}), rows AS (SELECT r.*,v.permission,v.grantId,v.ownerName,COALESCE(v.ownerName,CASE WHEN r.path='/' THEN 'Shared root' ELSE substr(r.path,length(parent.path)+CASE WHEN parent.path='/' THEN 1 ELSE 2 END) END) AS nameKey FROM visible v JOIN dav_resources r ON r.id=v.rootId LEFT JOIN dav_resources parent ON parent.id=r.parent_id WHERE ${guard.sql}) SELECT *,${sortSelect(p.sort)} FROM rows` +
          ps.where +
          ps.order,
      )
      .bind(
        actor.role,
        actor.id,
        actor.role,
        actor.id,
        actor.id,
        ...guard.binds,
        ...ps.values,
        p.limit + 1,
      )
      .all<PageRow>();
    return c.json({
      directory: null,
      breadcrumbs: [],
      items: results.slice(0, p.limit).map((r) =>
        view(
          r,
          {
            ownerId: r.user_id,
            rootId: r.id,
            rootPath: r.path,
            permission: r.permission!,
            grantId: r.grantId ?? null,
          },
          r.ownerName ?? null,
          admin,
        ),
      ),
      nextCursor: nextCursor(results, p),
    });
  }
  const target = await resolve(c, parentId);
  if (!target || target.resource.kind !== "directory") return notFound(c);
  const { access: a, resource: r } = target,
    guard = accessGuard(c, target),
    n = await ownerName(c, r.user_id);
  const { results } = await db
    .prepare(
      `WITH rows AS (SELECT *,substr(path,CASE WHEN ?='/' THEN 2 ELSE length(?)+2 END) AS nameKey FROM dav_resources WHERE user_id=? AND parent_id=? AND ${guard.sql}) SELECT *,${sortSelect(p.sort)} FROM rows` +
        ps.where +
        ps.order,
    )
    .bind(r.path, r.path, r.user_id, r.id, ...guard.values, ...ps.values, p.limit + 1)
    .all<PageRow>();
  const trail = await breadcrumbs(c, target, n);
  if (!trail.some((x) => x.id === r.id)) return notFound(c);
  return c.json({
    directory: view(r, a, n, admin),
    breadcrumbs: trail,
    items: results.slice(0, p.limit).map((x) => view(x, a, n, admin)),
    nextCursor: nextCursor(results, p),
  });
});
resources.get("/resources/:id", async (c) => {
  const target = await resolve(c, c.req.param("id"));
  if (!target) return notFound(c);
  return c.json({
    resource: view(
      target.resource,
      target.access,
      await ownerName(c, target.resource.user_id),
      c.get("webPrincipal").role === "admin",
    ),
  });
});
resources.post("/resources", async (c) => {
  const body = await readObject(c);
  if (!body || typeof body.parentId !== "string")
    return c.json({ error: "Invalid parentId or name" }, 400);
  const target = await resolve(c, body.parentId, true);
  if (!target) return denied(c, body.parentId);
  const path = childPath(target.resource, body.name);
  if (!path || target.resource.kind !== "directory")
    return c.json({ error: "Invalid directory or name" }, 400);
  return operation(c, "MKCOL", path, target, accessGuard(c, target, true));
});
resources.post("/resources/upload", async (c) => {
  const parentId = c.req.query("parentId"),
    name = c.req.query("name");
  if (!parentId || !name) return c.json({ error: "parentId and name required" }, 400);
  const target = await resolve(c, parentId, true);
  if (!target) return denied(c, parentId);
  const path = childPath(target.resource, name);
  if (!path || target.resource.kind !== "directory")
    return c.json({ error: "Invalid directory or name" }, 400);
  return operation(c, "PUT", path, target, accessGuard(c, target, true), {
    stream: true,
    create: true,
  });
});
resources.get("/resources/:id/content", async (c) => {
  const target = await resolve(c, c.req.param("id"));
  if (!target) return notFound(c);
  return operation(c, "GET", target.resource.path, target, accessGuard(c, target));
});
resources.put("/resources/:id/content", async (c) => {
  const error = requireMatch(c);
  if (error) return error;
  const target = await resolve(c, c.req.param("id"), true);
  if (!target) return denied(c, c.req.param("id"));
  if (target.resource.kind !== "file") return c.json({ error: "File required" }, 400);
  return operation(c, "PUT", target.resource.path, target, accessGuard(c, target, true), {
    stream: true,
  });
});
resources.delete("/resources/:id", async (c) => {
  const error = requireMatch(c);
  if (error) return error;
  const target = await resolve(c, c.req.param("id"), true);
  if (!target) return denied(c, c.req.param("id"));
  if (target.resource.id === target.access.rootId)
    return c.json({ error: "Cannot delete root" }, 403);
  return operation(c, "DELETE", target.resource.path, target, accessGuard(c, target, true));
});
async function relocate(c: Ctx, move: boolean) {
  if (move) {
    const error = requireMatch(c);
    if (error) return error;
  }
  const id = c.req.param("id") ?? "",
    body = await readObject(c);
  if (
    !body ||
    (body.parentId !== undefined && typeof body.parentId !== "string") ||
    (body.name !== undefined && typeof body.name !== "string") ||
    (body.overwrite !== undefined && typeof body.overwrite !== "boolean")
  )
    return c.json({ error: "Invalid move/copy target" }, 400);
  const source = await resolve(c, id, move);
  if (!source) return move ? denied(c, id) : notFound(c);
  if (source.resource.path === "/" || (move && source.resource.id === source.access.rootId))
    return c.json({ error: "Cannot move or copy root" }, 403);
  const parentId = body.parentId ?? source.resource.parent_id;
  if (typeof parentId !== "string") return c.json({ error: "Target parent required" }, 400);
  const target = await resolve(c, parentId, true);
  if (!target) return denied(c, parentId);
  if (source.resource.user_id !== target.resource.user_id)
    return c.json({ error: "Cross-space move/copy is not supported" }, 409);
  const dest = childPath(target.resource, body.name ?? leaf(source.resource.path));
  if (!dest || target.resource.kind !== "directory")
    return c.json({ error: "Invalid destination" }, 400);
  if (dest === source.resource.path)
    return c.json({ error: "Source and destination are identical" }, 400);
  return operation(
    c,
    move ? "MOVE" : "COPY",
    source.resource.path,
    source,
    and(accessGuard(c, source, move), accessGuard(c, target, true)),
    { destination: dest, overwrite: body.overwrite === true },
  );
}
resources.patch("/resources/:id", (c) => relocate(c, true));
resources.post("/resources/:id/copy", (c) => relocate(c, false));
