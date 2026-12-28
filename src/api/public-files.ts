import { Hono, type Context } from "hono";
import { Buffer } from "node:buffer";
import { getRuntime } from "../runtime/context.ts";
import type { AppEnv } from "../auth/middleware.ts";
import { requireWebAdmin, requireWebSession } from "../auth/session.ts";
import { pageLimit, sessionCondition } from "../auth/accounts.ts";
import { readObject } from "../auth/admin.ts";
import { decideRange, isNotModified } from "../http/content.ts";
import { normalizePath } from "../auth/paths.ts";
import { sha256Hex } from "../migration/sha256.ts";

type Ctx = Context<AppEnv>;
type ShareKind = "file" | "directory";
type EntrySort = "name" | "size" | "modifiedAt";
type Row = {
  id: string;
  resourceId: string;
  ownerId: string;
  ownerUsername: string;
  resourcePath: string;
  kind: ShareKind;
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  version: string;
  publishedAt: string;
  publishedBy: string;
};
type StoredPublicFile = {
  name: string;
  object_key: string;
  size: number;
  content_type: string | null;
  modified_at: string;
  version: string;
};
type EntryMeta = {
  path: string;
  kind: ShareKind;
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  version: string;
};
type EntryRow = Row & {
  dirPath: string | null;
  dirKind: ShareKind | null;
  dirSize: number | null;
  dirContentType: string | null;
  dirCreatedAt: string | null;
  dirModifiedAt: string | null;
  dirVersion: string | null;
  entryPath: string | null;
  entryKind: ShareKind | null;
  entrySize: number | null;
  entryContentType: string | null;
  entryCreatedAt: string | null;
  entryModifiedAt: string | null;
  entryVersion: string | null;
  entryNameKey: string | null;
  sortValue: string | number | null;
};
type ItemRow = Row & {
  entryPath: string | null;
  entryKind: ShareKind | null;
  entrySize: number | null;
  entryContentType: string | null;
  entryCreatedAt: string | null;
  entryModifiedAt: string | null;
  entryVersion: string | null;
};
type ContentRow = {
  rootPath: string;
  rootKind: ShareKind;
  rootObjectKey: string | null;
  rootSize: number;
  rootContentType: string | null;
  rootModifiedAt: string;
  rootVersion: string;
  entryKind: ShareKind | null;
  entryObjectKey: string | null;
  entrySize: number | null;
  entryContentType: string | null;
  entryModifiedAt: string | null;
  entryVersion: string | null;
};
type Page = { limit: number; after: { publishedAt: string; id: string } | null };
type EntryPage = {
  limit: number;
  sort: EntrySort;
  order: "asc" | "desc";
  after: { name: string; value: string | number } | null;
};
const PUBLIC_BASE = "/api/v1/public/files";
const ENTRY_SORT: Record<EntrySort, string> = {
  name: "nameKey",
  size: "size",
  modifiedAt: "modifiedAt",
};
const SELECT =
  "SELECT p.id,p.resource_id AS resourceId,r.user_id AS ownerId,owner.username AS ownerUsername,r.path AS resourcePath,r.kind,r.size,r.content_type AS contentType,r.created_at AS createdAt,r.modified_at AS modifiedAt,r.version,p.created_at AS publishedAt,publisher.username AS publishedBy FROM public_shares p JOIN dav_resources r ON r.id=p.resource_id AND r.path<>'/' JOIN users owner ON owner.id=r.user_id JOIN users publisher ON publisher.id=p.created_by";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers":
    "ETag, Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Last-Modified",
};
const leaf = (path: string) => path.split("/").at(-1) || path;
const etag = (version: string) => '"' + version + '"';
const shareBase = (id: string) => PUBLIC_BASE + "/" + encodeURIComponent(id);

function parsePublicPath(
  raw: string | undefined,
  opts: { required: boolean; allowRoot: boolean },
): string | null {
  if (raw === undefined) return opts.required ? null : "/";
  if (!raw || raw.length > 2048) return null;
  try {
    const normalized = normalizePath(raw.startsWith("/") ? raw : "/" + raw);
    if (!opts.allowRoot && normalized === "/") return null;
    return normalized;
  } catch {
    return null;
  }
}

function page(c: Ctx): Page | null {
  const limit = pageLimit(c.req.query("limit"));
  if (!limit) return null;
  const raw = c.req.query("cursor");
  let after: Page["after"] = null;
  if (raw !== undefined) {
    if (!raw || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    try {
      const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
        publishedAt?: unknown;
        id?: unknown;
      };
      if (
        typeof value.publishedAt !== "string" ||
        value.publishedAt.length > 64 ||
        typeof value.id !== "string" ||
        !value.id ||
        value.id.length > 128
      )
        return null;
      after = { publishedAt: value.publishedAt, id: value.id };
    } catch {
      return null;
    }
  }
  return { limit, after };
}
function nextCursor(rows: Row[], limit: number) {
  const last = rows[limit - 1];
  return rows.length > limit && last
    ? Buffer.from(JSON.stringify({ publishedAt: last.publishedAt, id: last.id })).toString(
        "base64url",
      )
    : null;
}
function entryPage(c: Ctx, shareId: string, path: string): EntryPage | null {
  const limit = pageLimit(c.req.query("limit"));
  const sort = c.req.query("sort") ?? "name";
  const order = c.req.query("order") ?? "asc";
  if (!limit || !Object.hasOwn(ENTRY_SORT, sort) || (order !== "asc" && order !== "desc"))
    return null;
  let after: EntryPage["after"] = null;
  const raw = c.req.query("cursor");
  if (raw !== undefined) {
    if (!raw || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    try {
      const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
        shareId?: unknown;
        pathHash?: unknown;
        sort?: unknown;
        order?: unknown;
        name?: unknown;
        value?: unknown;
      };
      if (
        value.shareId !== shareId ||
        value.pathHash !== sha256Hex(path) ||
        value.sort !== sort ||
        value.order !== order ||
        typeof value.name !== "string" ||
        !value.name ||
        value.name.length > 1024
      )
        return null;
      if (sort === "size") {
        if (
          typeof value.value !== "number" ||
          !Number.isSafeInteger(value.value) ||
          value.value < 0
        )
          return null;
        after = { name: value.name, value: value.value };
      } else {
        if (typeof value.value !== "string" || value.value.length > 1024) return null;
        after = { name: value.name, value: value.value };
      }
    } catch {
      return null;
    }
  }
  return { limit, sort: sort as EntrySort, order, after };
}
function entryPageSql(p: EntryPage) {
  const column = ENTRY_SORT[p.sort];
  const direction = p.order === "asc" ? "ASC" : "DESC";
  const op = p.order === "asc" ? ">" : "<";
  if (p.sort === "name") {
    return {
      where: p.after ? ` WHERE nameKey${op}?` : "",
      values: p.after ? [p.after.name] : [],
      order: ` ORDER BY nameKey ${direction} LIMIT ?`,
      outerOrder: ` ORDER BY p.entryNameKey ${direction}`,
    };
  }
  return {
    where: p.after ? ` WHERE (${column}${op}? OR (${column}=? AND nameKey${op}?))` : "",
    values: p.after ? [p.after.value, p.after.value, p.after.name] : [],
    order: ` ORDER BY ${column} ${direction},nameKey ${direction} LIMIT ?`,
    outerOrder: ` ORDER BY p.sortValue ${direction},p.entryNameKey ${direction}`,
  };
}
function nextEntryCursor(rows: EntryRow[], p: EntryPage, shareId: string, path: string) {
  const last = rows[p.limit - 1];
  return rows.length > p.limit && last && last.entryNameKey !== null && last.sortValue !== null
    ? Buffer.from(
        JSON.stringify({
          shareId,
          pathHash: sha256Hex(path),
          sort: p.sort,
          order: p.order,
          name: last.entryNameKey,
          value: last.sortValue,
        }),
      ).toString("base64url")
    : null;
}
function publicView(row: Row) {
  const base = shareBase(row.id);
  return {
    id: row.id,
    name: leaf(row.resourcePath),
    kind: row.kind,
    size: row.size,
    contentType: row.contentType,
    createdAt: row.createdAt,
    modifiedAt: row.modifiedAt,
    etag: etag(row.version),
    publishedAt: row.publishedAt,
    url: base,
    contentUrl: row.kind === "file" ? base + "/content" : null,
    entriesUrl: row.kind === "directory" ? base + "/entries" : null,
  };
}
function publicEntryView(shareId: string, rootPath: string, entry: EntryMeta) {
  const relPath = entry.path === rootPath ? "/" : entry.path.slice(rootPath.length);
  const base = shareBase(shareId);
  const pathQuery = relPath === "/" ? "" : "?path=" + encodeURIComponent(relPath);
  return {
    name: leaf(entry.path),
    path: relPath,
    kind: entry.kind,
    size: entry.size,
    contentType: entry.contentType,
    createdAt: entry.createdAt,
    modifiedAt: entry.modifiedAt,
    etag: etag(entry.version),
    url: base + "/item" + pathQuery,
    contentUrl:
      entry.kind === "file" ? base + "/content?path=" + encodeURIComponent(relPath) : null,
    entriesUrl: entry.kind === "directory" ? base + "/entries" + pathQuery : null,
  };
}
function publicBreadcrumbs(shareId: string, rootPath: string, relPath: string) {
  const base = shareBase(shareId);
  const items = [{ name: leaf(rootPath), path: "/", entriesUrl: base + "/entries" }];
  if (relPath === "/") return items;
  let current = "";
  for (const segment of relPath.slice(1).split("/")) {
    current += "/" + segment;
    items.push({
      name: segment,
      path: current,
      entriesUrl: base + "/entries?path=" + encodeURIComponent(current),
    });
  }
  return items;
}
function adminView(row: Row) {
  return {
    ...publicView(row),
    resourceId: row.resourceId,
    ownerId: row.ownerId,
    ownerUsername: row.ownerUsername,
    path: "/" + row.ownerUsername + (row.resourcePath === "/" ? "" : row.resourcePath),
    publishedBy: row.publishedBy,
  };
}
async function list(c: Ctx) {
  const p = page(c);
  if (!p) return c.json({ error: "Invalid pagination" }, 400);
  const { results } = await getRuntime(c)
    .db.prepare(
      SELECT +
        " WHERE (? IS NULL OR p.created_at<? OR (p.created_at=? AND p.id<?)) ORDER BY p.created_at DESC,p.id DESC LIMIT ?",
    )
    .bind(
      p.after?.publishedAt ?? null,
      p.after?.publishedAt ?? null,
      p.after?.publishedAt ?? null,
      p.after?.id ?? null,
      p.limit + 1,
    )
    .all<Row>();
  return { rows: results.slice(0, p.limit), nextCursor: nextCursor(results, p.limit) };
}
async function find(c: Ctx, id: string) {
  if (!id || id.length > 128) return null;
  return getRuntime(c)
    .db.prepare(SELECT + " WHERE p.id=?")
    .bind(id)
    .first<Row>();
}

export const publicAdmin = new Hono<AppEnv>();
publicAdmin.use("*", requireWebSession, requireWebAdmin);
publicAdmin.get("/public-files", async (c) => {
  const result = await list(c);
  if (result instanceof Response) return result;
  return c.json({ files: result.rows.map(adminView), nextCursor: result.nextCursor });
});
publicAdmin.post("/public-files", async (c) => {
  const body = await readObject(c);
  if (
    !body ||
    typeof body.resourceId !== "string" ||
    !body.resourceId ||
    body.resourceId.length > 128
  )
    return c.json({ error: "Invalid resourceId" }, 400);
  const db = getRuntime(c).db;
  const target = await db
    .prepare("SELECT id,kind,path FROM dav_resources WHERE id=?")
    .bind(body.resourceId)
    .first<{ id: string; kind: string; path: string }>();
  if (!target) return c.json({ error: "Resource not found" }, 404);
  if ((target.kind !== "file" && target.kind !== "directory") || target.path === "/")
    return c.json({ error: "Root spaces cannot be published" }, 400);
  const actor = c.get("webPrincipal"),
    guard = sessionCondition(c, true),
    id = crypto.randomUUID();
  const inserted = await db
    .prepare(
      "INSERT INTO public_shares(id,resource_id,created_by) SELECT ?,?,? WHERE " +
        guard.sql +
        " AND EXISTS(SELECT 1 FROM dav_resources r WHERE r.id=? AND r.path<>'/' AND r.kind IN ('file','directory')) ON CONFLICT(resource_id) DO NOTHING RETURNING id",
    )
    .bind(id, target.id, actor.id, ...guard.binds, target.id)
    .first<{ id: string }>();
  if (!inserted) {
    if (
      await db.prepare("SELECT id FROM public_shares WHERE resource_id=?").bind(target.id).first()
    )
      return c.json({ error: "Resource is already public" }, 409);
    if (!(await db.prepare("SELECT id FROM dav_resources WHERE id=?").bind(target.id).first()))
      return c.json({ error: "Resource not found" }, 404);
    return c.json({ error: "Session no longer authorized" }, 401);
  }
  const row = await find(c, inserted.id);
  return row
    ? c.json({ publicFile: adminView(row) }, 201)
    : c.json({ error: "Public share unavailable" }, 503);
});
publicAdmin.delete("/public-files/:id", async (c) => {
  const guard = sessionCondition(c, true);
  const result = await getRuntime(c)
    .db.prepare("DELETE FROM public_shares WHERE id=? AND " + guard.sql + " RETURNING id")
    .bind(c.req.param("id"), ...guard.binds)
    .first();
  return result ? c.body(null, 204) : c.json({ error: "Public share not found" }, 404);
});

function attachmentDisposition(name: string) {
  const fallback = name.replace(/[^ -~]|["\\%]/gu, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function serveStoredFile(c: Ctx, resource: StoredPublicFile) {
  const runtime = getRuntime(c);
  const currentEtag = etag(resource.version);
  const version = {
    size: resource.size,
    modifiedAt: resource.modified_at,
    etag: currentEtag,
  };
  const headers = new Headers({
    "Content-Type": resource.content_type ?? "application/octet-stream",
    "Content-Length": String(resource.size),
    ETag: currentEtag,
    "Last-Modified": new Date(resource.modified_at).toUTCString(),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": attachmentDisposition(resource.name),
    "Content-Security-Policy": "sandbox",
  });
  if (isNotModified(c.req.raw.headers, version)) {
    headers.delete("Content-Length");
    return new Response(null, { status: 304, headers });
  }
  const decision = decideRange(c.req.method, c.req.raw.headers, version);
  if (decision.kind === "unsatisfiable") {
    headers.delete("Content-Length");
    headers.set("Content-Range", "bytes */" + resource.size);
    return new Response(null, { status: 416, headers });
  }
  const range = decision.kind === "partial" ? decision.range : null;
  if (range) {
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${resource.size}`,
    );
    headers.set("Content-Length", String(range.length));
  }
  try {
    if (c.req.method === "HEAD") {
      if (!(await runtime.files.head(resource.object_key)))
        return c.json({ error: "Stored object unavailable" }, 503);
      return new Response(null, { status: 200, headers });
    }
    const object = await runtime.files.get(
      resource.object_key,
      range ? { range: { offset: range.offset, length: range.length } } : undefined,
    );
    if (!object) return c.json({ error: "Stored object unavailable" }, 503);
    return new Response(object.body, { status: range ? 206 : 200, headers });
  } catch {
    return c.json({ error: "Stored object unavailable" }, 503);
  }
}

export const publicApi = new Hono<AppEnv>();
publicApi.use("*", async (c, next) => {
  await next();
  for (const [key, value] of Object.entries(CORS)) c.res.headers.set(key, value);
});
publicApi.options("*", () => {
  const headers = new Headers({
    ...CORS,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-None-Match, If-Modified-Since, If-Range",
    "Access-Control-Max-Age": "86400",
  });
  return new Response(null, { status: 204, headers });
});
publicApi.get("/files", async (c) => {
  const result = await list(c);
  if (result instanceof Response) return result;
  return c.json({ files: result.rows.map(publicView), nextCursor: result.nextCursor });
});
publicApi.get("/files/:id", async (c) => {
  const row = await find(c, c.req.param("id"));
  return row ? c.json({ file: publicView(row) }) : c.json({ error: "Public share not found" }, 404);
});
publicApi.get("/files/:id/entries", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 128) return c.json({ error: "Public share not found" }, 404);
  const relPath = parsePublicPath(c.req.query("path"), { required: false, allowRoot: true });
  if (!relPath) return c.json({ error: "Invalid path" }, 400);
  const p = entryPage(c, id, relPath);
  if (!p) return c.json({ error: "Invalid pagination or sorting" }, 400);
  const ps = entryPageSql(p);
  const sortCol = ENTRY_SORT[p.sort];
  const { results } = await getRuntime(c)
    .db.prepare(
      `WITH share AS (${SELECT} WHERE p.id=?),
      target AS (
        SELECT t.id AS dirId,t.path AS dirPath,t.kind AS dirKind,t.size AS dirSize,t.content_type AS dirContentType,t.created_at AS dirCreatedAt,t.modified_at AS dirModifiedAt,t.version AS dirVersion
        FROM share s
        JOIN dav_resources t ON t.user_id=s.ownerId
          AND t.path=CASE WHEN ?='/' THEN s.resourcePath ELSE s.resourcePath||? END
          AND (t.path=s.resourcePath OR substr(t.path,1,length(s.resourcePath)+1)=s.resourcePath||'/')
        WHERE s.kind='directory'
      ),
      children AS (
        SELECT c.path,c.kind,c.size,c.content_type AS contentType,c.created_at AS createdAt,c.modified_at AS modifiedAt,c.version,
          substr(c.path,length(t.dirPath)+2) AS nameKey
        FROM share s
        JOIN target t ON t.dirKind='directory'
        JOIN dav_resources c ON c.user_id=s.ownerId
          AND c.parent_id=t.dirId
          AND substr(c.path,1,length(s.resourcePath)+1)=s.resourcePath||'/'
      ),
      paged AS (
        SELECT path AS entryPath,kind AS entryKind,size AS entrySize,contentType AS entryContentType,createdAt AS entryCreatedAt,modifiedAt AS entryModifiedAt,version AS entryVersion,nameKey AS entryNameKey,${sortCol} AS sortValue
        FROM children${ps.where}${ps.order}
      )
      SELECT s.id,s.resourceId,s.ownerId,s.ownerUsername,s.resourcePath,s.kind,s.size,s.contentType,s.createdAt,s.modifiedAt,s.version,s.publishedAt,s.publishedBy,
        t.dirPath,t.dirKind,t.dirSize,t.dirContentType,t.dirCreatedAt,t.dirModifiedAt,t.dirVersion,
        p.entryPath,p.entryKind,p.entrySize,p.entryContentType,p.entryCreatedAt,p.entryModifiedAt,p.entryVersion,p.entryNameKey,p.sortValue
      FROM share s
      LEFT JOIN target t ON 1=1
      LEFT JOIN paged p ON 1=1${ps.outerOrder}`,
    )
    .bind(id, relPath, relPath, ...ps.values, p.limit + 1)
    .all<EntryRow>();
  const first = results[0];
  if (!first) return c.json({ error: "Public share not found" }, 404);
  if (first.kind !== "directory") return c.json({ error: "Public share is not a folder" }, 400);
  if (first.dirPath === null || first.dirKind === null)
    return c.json({ error: "Public entry not found" }, 404);
  if (first.dirKind !== "directory") return c.json({ error: "Path is not a directory" }, 400);
  const childRows = results.filter((row) => row.entryPath !== null && row.entryKind !== null);
  const items = childRows.slice(0, p.limit).map((row) =>
    publicEntryView(first.id, first.resourcePath, {
      path: row.entryPath!,
      kind: row.entryKind!,
      size: row.entrySize!,
      contentType: row.entryContentType,
      createdAt: row.entryCreatedAt!,
      modifiedAt: row.entryModifiedAt!,
      version: row.entryVersion!,
    }),
  );
  return c.json({
    share: publicView(first),
    directory: publicEntryView(first.id, first.resourcePath, {
      path: first.dirPath,
      kind: first.dirKind,
      size: first.dirSize!,
      contentType: first.dirContentType,
      createdAt: first.dirCreatedAt!,
      modifiedAt: first.dirModifiedAt!,
      version: first.dirVersion!,
    }),
    breadcrumbs: publicBreadcrumbs(first.id, first.resourcePath, relPath),
    items,
    nextCursor: nextEntryCursor(childRows, p, first.id, relPath),
  });
});
publicApi.get("/files/:id/item", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 128) return c.json({ error: "Public share not found" }, 404);
  const relPath = parsePublicPath(c.req.query("path"), { required: false, allowRoot: true });
  if (!relPath) return c.json({ error: "Invalid path" }, 400);
  const row = await getRuntime(c)
    .db.prepare(
      `WITH share AS (${SELECT} WHERE p.id=?)
      SELECT s.*,
        t.path AS entryPath,t.kind AS entryKind,t.size AS entrySize,t.content_type AS entryContentType,t.created_at AS entryCreatedAt,t.modified_at AS entryModifiedAt,t.version AS entryVersion
      FROM share s
      LEFT JOIN dav_resources t ON s.kind='directory'
        AND t.user_id=s.ownerId
        AND t.path=CASE WHEN ?='/' THEN s.resourcePath ELSE s.resourcePath||? END
        AND (t.path=s.resourcePath OR substr(t.path,1,length(s.resourcePath)+1)=s.resourcePath||'/')`,
    )
    .bind(id, relPath, relPath)
    .first<ItemRow>();
  if (!row) return c.json({ error: "Public share not found" }, 404);
  if (row.kind !== "directory") return c.json({ error: "Public share is not a folder" }, 400);
  if (row.entryPath === null || row.entryKind === null)
    return c.json({ error: "Public entry not found" }, 404);
  return c.json({
    share: publicView(row),
    item: publicEntryView(row.id, row.resourcePath, {
      path: row.entryPath,
      kind: row.entryKind,
      size: row.entrySize!,
      contentType: row.entryContentType,
      createdAt: row.entryCreatedAt!,
      modifiedAt: row.entryModifiedAt!,
      version: row.entryVersion!,
    }),
  });
});
publicApi.get("/files/:id/content", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 128) return c.json({ error: "Public file not found" }, 404);
  const rawPath = c.req.query("path");
  let relPath: string | null = null;
  if (rawPath !== undefined) {
    relPath = parsePublicPath(rawPath, { required: true, allowRoot: false });
    if (!relPath) return c.json({ error: "Invalid path" }, 400);
  }
  const row = await getRuntime(c)
    .db.prepare(
      `SELECT r.path AS rootPath,r.kind AS rootKind,r.object_key AS rootObjectKey,r.size AS rootSize,r.content_type AS rootContentType,r.modified_at AS rootModifiedAt,r.version AS rootVersion,
        t.kind AS entryKind,t.object_key AS entryObjectKey,t.size AS entrySize,t.content_type AS entryContentType,t.modified_at AS entryModifiedAt,t.version AS entryVersion
      FROM public_shares p
      JOIN dav_resources r ON r.id=p.resource_id AND r.path<>'/'
      LEFT JOIN dav_resources t ON r.kind='directory'
        AND ? IS NOT NULL
        AND t.user_id=r.user_id
        AND t.path=r.path||?
        AND substr(t.path,1,length(r.path)+1)=r.path||'/'
      WHERE p.id=?`,
    )
    .bind(relPath, relPath, id)
    .first<ContentRow>();
  if (!row) return c.json({ error: "Public file not found" }, 404);
  if (row.rootKind === "file") {
    if (relPath !== null)
      return c.json({ error: "Path parameter is only supported for folder shares" }, 400);
    return serveStoredFile(c, {
      name: leaf(row.rootPath),
      object_key: row.rootObjectKey!,
      size: row.rootSize,
      content_type: row.rootContentType,
      modified_at: row.rootModifiedAt,
      version: row.rootVersion,
    });
  }
  if (relPath === null) return c.json({ error: "File path is required for folder shares" }, 400);
  if (row.entryKind === null) return c.json({ error: "Public file not found" }, 404);
  if (row.entryKind !== "file") return c.json({ error: "Path is not a file" }, 400);
  return serveStoredFile(c, {
    name: leaf(relPath),
    object_key: row.entryObjectKey!,
    size: row.entrySize!,
    content_type: row.entryContentType,
    modified_at: row.entryModifiedAt!,
    version: row.entryVersion!,
  });
});
