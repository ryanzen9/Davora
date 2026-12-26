import { Hono, type Context } from "hono";
import { Buffer } from "node:buffer";
import type { AppEnv } from "../auth/middleware.ts";
import { requireWebAdmin, requireWebSession } from "../auth/session.ts";
import { pageLimit, sessionCondition } from "../auth/accounts.ts";
import { readObject } from "../auth/admin.ts";

type Ctx = Context<AppEnv>;
type Row = {
  id: string;
  resourceId: string;
  ownerId: string;
  ownerUsername: string;
  resourcePath: string;
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  version: string;
  publishedAt: string;
  publishedBy: string;
};
type StoredPublicFile = {
  object_key: string;
  size: number;
  content_type: string | null;
  modified_at: string;
  version: string;
};
type Page = { limit: number; after: { publishedAt: string; id: string } | null };
const PUBLIC_BASE = "/api/v1/public/files";
const SELECT =
  "SELECT p.id,p.resource_id AS resourceId,r.user_id AS ownerId,owner.username AS ownerUsername,r.path AS resourcePath,r.size,r.content_type AS contentType,r.created_at AS createdAt,r.modified_at AS modifiedAt,r.version,p.created_at AS publishedAt,publisher.username AS publishedBy FROM public_shares p JOIN dav_resources r ON r.id=p.resource_id AND r.kind='file' JOIN users owner ON owner.id=r.user_id JOIN users publisher ON publisher.id=p.created_by";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers":
    "ETag, Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Last-Modified",
};
const leaf = (path: string) => path.split("/").at(-1) || path;
const etag = (version: string) => '"' + version + '"';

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
function publicView(row: Row) {
  return {
    id: row.id,
    name: leaf(row.resourcePath),
    kind: "file" as const,
    size: row.size,
    contentType: row.contentType,
    createdAt: row.createdAt,
    modifiedAt: row.modifiedAt,
    etag: etag(row.version),
    publishedAt: row.publishedAt,
    url: PUBLIC_BASE + "/" + encodeURIComponent(row.id),
    contentUrl: PUBLIC_BASE + "/" + encodeURIComponent(row.id) + "/content",
  };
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
  const { results } = await c.env.DB.prepare(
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
  return c.env.DB.prepare(SELECT + " WHERE p.id=?")
    .bind(id)
    .first<Row>();
}
function rangeOf(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  let start: number, end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  }
  return Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start < size &&
    end >= start
    ? { offset: start, length: end - start + 1 }
    : null;
}
function matchesEtag(header: string, current: string) {
  const value = header.trim();
  if (value === "*") return true;
  const items = value.match(/(?:W\/)?"[!#-~\x80-\xff]*"/g);
  if (
    !items?.length ||
    !/^(?:W\/)?"[!#-~\x80-\xff]*"(?:[ \t]*,[ \t]*(?:W\/)?"[!#-~\x80-\xff]*")*$/.test(value)
  )
    return false;
  return items.some((item) => item.replace(/^W\//, "") === current);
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
  const target = await c.env.DB.prepare("SELECT id,kind FROM dav_resources WHERE id=?")
    .bind(body.resourceId)
    .first<{ id: string; kind: string }>();
  if (!target) return c.json({ error: "File not found" }, 404);
  if (target.kind !== "file") return c.json({ error: "Only files can be published" }, 400);
  const actor = c.get("webPrincipal"),
    guard = sessionCondition(c, true),
    id = crypto.randomUUID();
  const inserted = await c.env.DB.prepare(
    "INSERT INTO public_shares(id,resource_id,created_by) SELECT ?,?,? WHERE " +
      guard.sql +
      " ON CONFLICT(resource_id) DO NOTHING RETURNING id",
  )
    .bind(id, target.id, actor.id, ...guard.binds)
    .first<{ id: string }>();
  if (!inserted) {
    if (
      await c.env.DB.prepare("SELECT id FROM public_shares WHERE resource_id=?")
        .bind(target.id)
        .first()
    )
      return c.json({ error: "File is already public" }, 409);
    return c.json({ error: "Session no longer authorized" }, 401);
  }
  const row = await find(c, inserted.id);
  return row
    ? c.json({ publicFile: adminView(row) }, 201)
    : c.json({ error: "Public file unavailable" }, 503);
});
publicAdmin.delete("/public-files/:id", async (c) => {
  const guard = sessionCondition(c, true);
  const result = await c.env.DB.prepare(
    "DELETE FROM public_shares WHERE id=? AND " + guard.sql + " RETURNING id",
  )
    .bind(c.req.param("id"), ...guard.binds)
    .first();
  return result ? c.body(null, 204) : c.json({ error: "Public file not found" }, 404);
});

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
  return row ? c.json({ file: publicView(row) }) : c.json({ error: "Public file not found" }, 404);
});
publicApi.get("/files/:id/content", async (c) => {
  const id = c.req.param("id");
  if (!id || id.length > 128) return c.json({ error: "Public file not found" }, 404);
  const resource = await c.env.DB.prepare(
    "SELECT r.object_key,r.size,r.content_type,r.modified_at,r.version FROM public_shares p JOIN dav_resources r ON r.id=p.resource_id AND r.kind='file' WHERE p.id=?",
  )
    .bind(id)
    .first<StoredPublicFile>();
  if (!resource) return c.json({ error: "Public file not found" }, 404);
  const currentEtag = etag(resource.version);
  const headers = new Headers({
    "Content-Type": resource.content_type ?? "application/octet-stream",
    "Content-Length": String(resource.size),
    ETag: currentEtag,
    "Last-Modified": new Date(resource.modified_at).toUTCString(),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "sandbox",
  });
  const noneMatch = c.req.header("If-None-Match");
  const modifiedSince = c.req.header("If-Modified-Since");
  const notModified =
    noneMatch !== undefined
      ? matchesEtag(noneMatch, currentEtag)
      : modifiedSince !== undefined &&
        !Number.isNaN(Date.parse(modifiedSince)) &&
        Math.floor(Date.parse(resource.modified_at) / 1000) <=
          Math.floor(Date.parse(modifiedSince) / 1000);
  if (notModified) {
    headers.delete("Content-Length");
    return new Response(null, { status: 304, headers });
  }
  const requested = c.req.header("Range");
  const ifRange = c.req.header("If-Range");
  const usable =
    requested &&
    (!ifRange ||
      ifRange === currentEtag ||
      (!Number.isNaN(Date.parse(ifRange)) &&
        Math.floor(Date.parse(resource.modified_at) / 1000) <=
          Math.floor(Date.parse(ifRange) / 1000)));
  const range = usable ? rangeOf(requested, resource.size) : null;
  if (usable && !range) {
    headers.delete("Content-Length");
    headers.set("Content-Range", "bytes */" + resource.size);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${resource.size}`,
    );
    headers.set("Content-Length", String(range.length));
  }
  try {
    if (c.req.method === "HEAD") {
      if (!(await c.env.FILES.head(resource.object_key)))
        return c.json({ error: "Stored object unavailable" }, 503);
      return new Response(null, { status: 200, headers });
    }
    const object = await c.env.FILES.get(
      resource.object_key,
      range ? { range: { offset: range.offset, length: range.length } } : undefined,
    );
    if (!object) return c.json({ error: "Stored object unavailable" }, 503);
    return new Response(object.body, { status: range ? 206 : 200, headers });
  } catch {
    return c.json({ error: "Stored object unavailable" }, 503);
  }
});
