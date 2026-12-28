import { Hono, type Context } from "hono";
import { Buffer } from "node:buffer";
import { getRuntime } from "../runtime/context.ts";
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
type ResourceWithShare = Resource & { publicShareId?: string | null };
type Resolved = { resource: ResourceWithShare; access: DirectoryAccess };
type Sort = "name" | "size" | "modifiedAt";
const FILE_CATEGORIES = ["images", "videos", "documents", "other"] as const;
type FileCategory = (typeof FILE_CATEGORIES)[number];
function isFileCategory(value: string): value is FileCategory {
  return (FILE_CATEGORIES as readonly string[]).includes(value);
}
type PageRow = ResourceWithShare & {
  sortValue: string | number;
  ownerName?: string | null;
  permission?: "read" | "write";
  grantId?: string | null;
};
const SORT: Record<Sort, string> = { name: "nameKey", size: "size", modifiedAt: "modified_at" };
const leaf = (path: string) => path.split("/").at(-1) || "/";
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const url = (c: Ctx, path: string) =>
  new URL("/dav" + encodePath(path), getRuntime(c).requestOrigin(c.req.raw).url).href;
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
  const fresh = await getRuntime(c)
    .db.prepare(
      "SELECT dav_resources.*,(SELECT ps.id FROM public_shares ps WHERE ps.resource_id=dav_resources.id) AS publicShareId FROM dav_resources WHERE id=? AND " +
        guard.sql,
    )
    .bind(id, ...guard.values)
    .first<ResourceWithShare>();
  return fresh ? { ...found, resource: fresh } : null;
}
async function denied(c: Ctx, id: string) {
  return (await resolve(c, id)) ? c.json({ error: "Read-only resource" }, 403) : notFound(c);
}
async function ownerName(c: Ctx, owner: string) {
  if (c.get("webPrincipal").role !== "admin" && c.get("webPrincipal").id !== owner) return null;
  return getRuntime(c)
    .db.prepare("SELECT username FROM users WHERE id=?")
    .bind(owner)
    .first<string>("username");
}
function view(r: ResourceWithShare, a: DirectoryAccess, name: string | null, admin: boolean) {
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
    ...(admin ? { publicShareId: r.publicShareId ?? null } : {}),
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
function page(c: Ctx, parentId: string | null, category?: FileCategory) {
  const limit = pageLimit(c.req.query("limit")),
    sort = c.req.query("sort") ?? "name",
    order = c.req.query("order") ?? "asc";
  if (!limit || !Object.hasOwn(SORT, sort) || (order !== "asc" && order !== "desc")) return null;
  let after: { id: string; value: string | number } | null = null;
  const raw = c.req.query("cursor");
  if (raw || (category && raw !== undefined)) {
    try {
      if (!raw || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
      const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      if (
        v.parentId !== parentId ||
        v.category !== category ||
        v.sort !== sort ||
        v.order !== order ||
        typeof v.id !== "string" ||
        v.id.length === 0 ||
        v.id.length > 128 ||
        (sort === "size"
          ? typeof v.value !== "number" || !Number.isSafeInteger(v.value) || v.value < 0
          : typeof v.value !== "string" || v.value.length > 1024)
      )
        return null;
      after = { id: v.id, value: v.value };
    } catch {
      return null;
    }
  }
  return { limit, sort: sort as Sort, order, parentId, category, after };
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
          category: p.category,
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
  const { results } = await getRuntime(c)
    .db.prepare(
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
    ctx.set("runtime", getRuntime(c));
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
    if (c.get("previewRequested")) ctx.set("previewRequested", true);
    const previewEtag = c.get("previewEtag");
    if (previewEtag !== undefined) ctx.set("previewEtag", previewEtag);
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
    const code = response.headers.get("X-Davora-Error");
    const h = new Headers(response.headers);
    h.delete("X-Davora-Error");
    h.set("Content-Type", "application/json");
    h.set("Cache-Control", "no-store");
    h.delete("Content-Length");
    return new Response(
      JSON.stringify({ error: text || "File operation failed", ...(code ? { code } : {}) }),
      {
        status: response.status,
        headers: h,
      },
    );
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
    db = getRuntime(c).db,
    admin = actor.role === "admin";
  if (!parentId) {
    const guard = sessionCondition(c, admin);
    const { results } = await db
      .prepare(
        `WITH visible AS (${visibleRootSql}), rows AS (SELECT r.*,v.permission,v.grantId,v.ownerName,COALESCE(v.ownerName,CASE WHEN r.path='/' THEN 'Shared root' ELSE substr(r.path,length(parent.path)+CASE WHEN parent.path='/' THEN 1 ELSE 2 END) END) AS nameKey FROM visible v JOIN dav_resources r ON r.id=v.rootId LEFT JOIN dav_resources parent ON parent.id=r.parent_id WHERE ${guard.sql}) SELECT *,(SELECT ps.id FROM public_shares ps WHERE ps.resource_id=rows.id) AS publicShareId,${sortSelect(p.sort)} FROM rows` +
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
      `WITH rows AS (SELECT *,substr(path,CASE WHEN ?='/' THEN 2 ELSE length(?)+2 END) AS nameKey FROM dav_resources WHERE user_id=? AND parent_id=? AND ${guard.sql}) SELECT *,(SELECT ps.id FROM public_shares ps WHERE ps.resource_id=rows.id) AS publicShareId,${sortSelect(p.sort)} FROM rows` +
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
// Extension matching is ASCII and uses the leaf name, not grant or owner paths.
// Recognized MIME types take precedence; extension fallback matches frontend file icons.
// All patterns below are fixed constants, never request-derived SQL.
const extensions = (values: readonly string[]) =>
  values.map((ext) => "lower(nameKey) LIKE '%." + ext + "'").join(" OR ");
const categorySql = `CASE
  WHEN mimeKey LIKE 'image/%' THEN 'images'
  WHEN mimeKey LIKE 'video/%' THEN 'videos'
  WHEN mimeKey LIKE 'text/%' OR mimeKey IN ('application/pdf','application/msword','application/vnd.ms-excel','application/vnd.ms-powerpoint','application/rtf','application/json','application/xml') OR mimeKey LIKE 'application/vnd.openxmlformats-officedocument.%' OR mimeKey LIKE 'application/vnd.oasis.opendocument.%' THEN 'documents'
  WHEN ${extensions(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "heic", "bmp", "tif", "tiff"])} THEN 'images'
  WHEN ${extensions(["mp4", "mov", "mkv", "avi", "webm", "m4v"])} THEN 'videos'
  WHEN ${extensions(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "rtf", "odt", "ods", "odp", "json", "xml"])} THEN 'documents'
  ELSE 'other' END`;

// Access, role, grant revocation, resource membership and deduplication are
// checked in ONE SQLite snapshot. The rank mirrors resolveResource: own/admin
// access or strongest write grant, then the deepest grant and stable grant ID.
// The authorization row also distinguishes a revoked session from an empty listing.
function categoryRows(c: Ctx) {
  const actor = c.get("webPrincipal");
  const guard = sessionCondition(c, actor.role === "admin");
  return {
    sql: `WITH authorization AS (SELECT CASE WHEN ${guard.sql} AND EXISTS(SELECT 1 FROM users u WHERE u.id=? AND u.role=?) THEN 1 ELSE 0 END AS authorized),
      visible AS (${visibleRootSql}),
      ranked AS (
        SELECT r.*,v.ownerId,v.rootId,v.rootPath,v.permission,v.grantId,v.ownerName,
          substr(r.path,CASE WHEN parent.path='/' THEN 2 ELSE length(parent.path)+2 END) AS nameKey,
          lower(trim(substr(COALESCE(r.content_type,'')||';',1,instr(COALESCE(r.content_type,'')||';',';')-1))) AS mimeKey,
          ROW_NUMBER() OVER(PARTITION BY r.id ORDER BY CASE v.permission WHEN 'write' THEN 0 ELSE 1 END,length(v.rootPath) DESC,v.grantId) AS grantRank
        FROM visible v
        JOIN dav_resources r ON r.user_id=v.ownerId AND (v.rootPath='/' OR substr(r.path,1,length(v.rootPath)+1)=v.rootPath||'/') AND r.kind='file'
        JOIN dav_resources parent ON parent.id=r.parent_id AND parent.user_id=r.user_id
        WHERE (SELECT authorized FROM authorization)=1
      ),
      classified AS (SELECT *,${categorySql} AS category FROM ranked WHERE grantRank=1)`,
    binds: [
      ...guard.binds,
      actor.id,
      actor.role,
      actor.role,
      actor.id,
      actor.role,
      actor.id,
      actor.id,
    ],
  };
}
type CategoryRow = PageRow & DirectoryAccess;
type CategoryPageRow = (CategoryRow & { authorized: number }) | { authorized: number; id: null };
resources.get("/resources/categories", async (c) => {
  const rows = categoryRows(c);
  const counts = await getRuntime(c)
    .db.prepare(
      rows.sql +
        `
    SELECT authorized,
    COUNT(CASE WHEN category='images' THEN 1 END) AS images,
    COUNT(CASE WHEN category='videos' THEN 1 END) AS videos,
    COUNT(CASE WHEN category='documents' THEN 1 END) AS documents,
    COUNT(CASE WHEN category='other' THEN 1 END) AS other
    FROM authorization LEFT JOIN classified ON authorized=1 GROUP BY authorized`,
    )
    .bind(...rows.binds)
    .first<{
      authorized: number;
      images: number;
      videos: number;
      documents: number;
      other: number;
    }>();
  if (!counts?.authorized) return c.json({ error: "Session no longer authorized" }, 401);
  const { images, videos, documents, other } = counts;
  return c.json({ counts: { images, videos, documents, other } });
});
resources.get("/resources/categories/:category", async (c) => {
  const category = c.req.param("category");
  if (!isFileCategory(category)) return c.json({ error: "Invalid file category" }, 400);
  const p = page(c, null, category);
  if (!p || c.req.query("parentId") !== undefined)
    return c.json({ error: "Invalid pagination or sorting" }, 400);
  const ps = pageSql(p);
  const rows = categoryRows(c);
  const direction = p.order === "asc" ? "ASC" : "DESC";
  const { results } = await getRuntime(c)
    .db.prepare(
      rows.sql +
        `,
    categoryRows AS (SELECT *,${sortSelect(p.sort)} FROM classified WHERE category=?),
    paged AS (SELECT * FROM categoryRows${ps.where}${ps.order})
    SELECT a.authorized,p.*,(SELECT ps.id FROM public_shares ps WHERE ps.resource_id=p.id) AS publicShareId FROM authorization a LEFT JOIN paged p ON a.authorized=1
    ORDER BY p.sortValue ${direction},p.id ${direction}`,
    )
    .bind(...rows.binds, category, ...ps.values, p.limit + 1)
    .all<CategoryPageRow>();
  if (!results[0]?.authorized) return c.json({ error: "Session no longer authorized" }, 401);
  const items = results.filter(
    (r): r is CategoryRow & { authorized: number } => typeof r.id === "string",
  );
  return c.json({
    directory: null,
    breadcrumbs: [],
    items: items
      .slice(0, p.limit)
      .map((r) => view(r, r, r.ownerName ?? null, c.get("webPrincipal").role === "admin")),
    nextCursor: nextCursor(items, p),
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
  if (c.req.query("preview") === "1") {
    const pinnedEtag = c.req.query("etag");
    if (pinnedEtag !== undefined && (!pinnedEtag || pinnedEtag.length > 256))
      return c.json({ error: "Invalid preview version" }, 400);
    c.set("previewRequested", true);
    if (pinnedEtag !== undefined) c.set("previewEtag", pinnedEtag);
  }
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
