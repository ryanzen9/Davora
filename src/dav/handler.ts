import type { Context } from "hono";
import type { AppEnv } from "../auth/middleware.ts";
import { detectPreview, previewLimit, readPreviewHead, type PreviewInfo } from "../api/preview.ts";
import { credentialGuard } from "../auth/resource-access.ts";
import { destinationPath, withinScope } from "../auth/paths.ts";
import {
  DavError,
  ConcurrentChangeError,
  Store,
  type Resource,
  id,
  now,
  parentPath,
} from "./store.ts";
import {
  DAV,
  type Name,
  type Element,
  href,
  isDav,
  sameName,
  tag,
  xmlEscape,
  parseXml,
  readBounded,
  multiStatus,
  propstat,
  response,
  serializeElement,
} from "./xml.ts";
import {
  BUFFERED_UPLOAD_MESSAGE,
  CONTENT_LENGTH_MISMATCH,
  INVALID_CONTENT_LENGTH,
  MAX_BUFFERED_UPLOAD,
  UPLOAD_LIMIT_BUFFERED,
  isolateUploadBufferBudget,
  readUploadBounded,
  releaseUploadBuffer,
} from "./upload.ts";

type Ctx = Context<AppEnv>;
type Lock = {
  token: string;
  credential_id: string;
  path: string;
  depth: string;
  expires_at: number;
  owner_xml?: string | null;
  root_kind?: Resource["kind"];
};
type DeadProperty = Name & { value: string; xml?: string };
const METHODS =
  "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, MKCOL, DELETE, COPY, MOVE, LOCK, UNLOCK";
const LIVE = [
  "resourcetype",
  "displayname",
  "creationdate",
  "getlastmodified",
  "getetag",
  "getcontentlength",
  "getcontenttype",
  "supportedlock",
  "lockdiscovery",
];
function validatePath(path: string) {
  if (
    path.length > 2048 ||
    path.split("/").length > 65 ||
    path.split("/").some((s) => new TextEncoder().encode(s).length > 255)
  )
    throw new DavError(414, "Resource path too long");
}
const etag = (resource: Resource) => '"' + resource.version + '"';
const property = (resource: Resource): DeadProperty[] => JSON.parse(resource.properties);
const names = (elements: Element[]): Name[] => elements.map(({ uri, local }) => ({ uri, local }));

function checkConditions(request: Request, resource: Resource | null, read = false) {
  const match = request.headers.get("If-Match");
  const noneMatch = request.headers.get("If-None-Match");
  const current = resource ? etag(resource) : null;
  const includes = (header: string, weak: boolean) => {
    const value = header.trim();
    if (value === "*") return current !== null;
    // Commas and asterisks can appear *inside* opaque entity-tags. Do not split
    // the field on commas or accidentally treat a quoted asterisk as wildcard.
    const items = value.match(/(?:W\/)?"[!#-~\x80-\xff]*"/g);
    if (
      !items?.length ||
      !/^(?:W\/)?"[!#-~\x80-\xff]*"(?:[ \t]*,[ \t]*(?:W\/)?"[!#-~\x80-\xff]*")*$/.test(value)
    )
      throw new DavError(400, "Invalid entity-tag condition");
    return (
      current !== null && items.some((item) => (weak ? item.replace(/^W\//, "") : item) === current)
    );
  };
  if (match !== null && !includes(match, false)) throw new DavError(412, "If-Match failed");
  if (!match && resource && request.headers.has("If-Unmodified-Since")) {
    const date = Date.parse(request.headers.get("If-Unmodified-Since")!);
    if (
      !Number.isNaN(date) &&
      Math.floor(Date.parse(resource.modified_at) / 1000) > Math.floor(date / 1000)
    )
      throw new DavError(412, "If-Unmodified-Since failed");
  }
  if (noneMatch !== null && includes(noneMatch, true)) return read ? 304 : 412;
  if (read && noneMatch === null && resource && request.headers.has("If-Modified-Since")) {
    const date = Date.parse(request.headers.get("If-Modified-Since")!);
    if (
      !Number.isNaN(date) &&
      Math.floor(Date.parse(resource.modified_at) / 1000) <= Math.floor(date / 1000)
    )
      return 304;
  }
  return null;
}

const lockCovers = (lock: Lock, path: string) =>
  path === lock.path || (lock.depth === "infinity" && withinScope(path, lock.path));
async function locks(store: Store): Promise<Lock[]> {
  const result = await store
    .statement(
      "SELECT l.*,r.kind AS root_kind FROM dav_locks l LEFT JOIN dav_resources r ON r.user_id=l.user_id AND r.path=l.path WHERE l.user_id=? AND l.expires_at>?",
      store.user,
      Date.now(),
    )
    .all<Lock>();
  return result.results;
}
function lockXml(lock: Lock, revealToken: boolean) {
  return `<D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>${lock.depth}</D:depth>${revealToken ? (lock.owner_xml ?? "") : ""}<D:timeout>Second-${Math.max(0, Math.ceil((lock.expires_at - Date.now()) / 1000))}</D:timeout>${revealToken ? "<D:locktoken><D:href>" + xmlEscape(lock.token) + "</D:href></D:locktoken>" : ""}<D:lockroot><D:href>${xmlEscape(href({ path: lock.path, kind: lock.root_kind ?? "file" }))}</D:href></D:lockroot></D:activelock>`;
}

// Supported If syntax: positive/negative tokens and ETags in OR'd lists, optionally tagged
// by same-origin resource URLs. Invalid syntax fails closed rather than bypassing locks.
type IfTerm = { not: boolean; type: "token" | "etag"; value: string };
type IfList = { path: string; terms: IfTerm[] };
function parseIf(request: Request, source: string): IfList[] {
  const value = request.headers.get("If");
  if (value === null) return [];
  if (!value.trim() || value.length > 16384) throw new DavError(400, "Invalid If header");
  let rest = value.trim(),
    path = source,
    tagged = false,
    untagged = false;
  const lists: IfList[] = [];
  while (rest) {
    const uri = /^<([^<>]+)>\s*/.exec(rest);
    if (uri) {
      if (untagged) throw new DavError(400, "Mixed If header forms");
      tagged = true;
      try {
        path = destinationPath(uri[1], new URL(request.url));
      } catch {
        throw new DavError(400, "Invalid If resource");
      }
      rest = rest.slice(uri[0].length);
    } else if (!tagged) untagged = true;
    const list = /^\(([^()]*)\)\s*/.exec(rest);
    if (!list) throw new DavError(400, "Invalid If header");
    rest = rest.slice(list[0].length);
    let terms = list[1].trim();
    const parsed: IfTerm[] = [];
    while (terms) {
      const m = /^(?:(Not)\s+)?(?:<([^<>]+)>|\[([^[\]]+)\])\s*/.exec(terms);
      if (!m) throw new DavError(400, "Invalid If condition");
      parsed.push({ not: !!m[1], type: m[2] ? "token" : "etag", value: m[2] ?? m[3] });
      terms = terms.slice(m[0].length);
    }
    if (!parsed.length) throw new DavError(400, "Empty If condition");
    lists.push({ path, terms: parsed });
    if (lists.length > 64 || parsed.length > 64) throw new DavError(400, "If header too complex");
  }
  return lists;
}

async function checkedTokens(c: Ctx, store: Store, active: Lock[], path: string) {
  const result = new Map<string, Set<string>>();
  const lists = parseIf(c.req.raw, path);
  const targets = new Set(lists.map((l) => l.path));
  if (targets.size > 16) throw new DavError(400, "Too many If resource tags");
  for (const target of targets) {
    if (!withinScope(target, c.get("principal").scope))
      throw new DavError(403, "Forbidden If resource");
    const resource = await store.get(target);
    const matching = lists
      .filter((l) => l.path === target)
      .filter((l) =>
        l.terms.every((term) => {
          const truth =
            term.type === "etag"
              ? !!resource && etag(resource) === term.value
              : active.some((lock) => lock.token === term.value && lockCovers(lock, target));
          return term.not ? !truth : truth;
        }),
      );
    if (!matching.length) throw new DavError(412, "If condition failed");
    result.set(
      target,
      new Set(
        matching.flatMap((l) =>
          l.terms.filter((t) => !t.not && t.type === "token").map((t) => t.value),
        ),
      ),
    );
  }
  return result;
}
class LockProtocolError extends DavError {
  readonly condition: string;
  readonly paths: string[];
  constructor(status: number, message: string, condition: string, paths: string[] = []) {
    super(status, message);
    this.condition = condition;
    this.paths = paths;
  }
}
function requireLocks(
  c: Ctx,
  active: Lock[],
  tokens: Map<string, Set<string>>,
  paths: string[],
  recursive = false,
) {
  for (const lock of active) {
    const affected = paths.some(
      (path) => lockCovers(lock, path) || (recursive && withinScope(lock.path, path)),
    );
    if (!affected) continue;
    const permitted =
      lock.credential_id === c.get("principal").id &&
      [...tokens].some(([path, set]) => lockCovers(lock, path) && set.has(lock.token));
    if (!permitted) {
      // Never reveal an ancestor outside a directory-scoped credential.
      const scope = c.get("principal").scope;
      const visible = withinScope(lock.path, scope)
        ? lock.path
        : (paths.find((path) => withinScope(path, scope)) ?? c.get("resourcePath"));
      throw new LockProtocolError(423, "Resource locked", "lock-token-submitted", [
        href({ path: visible, kind: visible === lock.path ? (lock.root_kind ?? "file") : "file" }),
      ]);
    }
  }
}

function valueOf(
  resource: Resource,
  name: Name,
  active: Lock[],
  credential: string,
): string | undefined {
  if (name.uri === DAV) {
    switch (name.local) {
      case "resourcetype":
        return resource.kind === "directory" ? "<D:collection/>" : "";
      case "displayname":
        return (
          property(resource).find((p) => sameName(p, name))?.value ??
          xmlEscape(resource.path.split("/").pop() || "Davora")
        );
      case "creationdate":
        return resource.created_at;
      case "getlastmodified":
        return new Date(resource.modified_at).toUTCString();
      case "getetag":
        return xmlEscape(etag(resource));
      case "getcontentlength":
        return resource.kind === "file" ? String(resource.size) : undefined;
      case "getcontenttype":
        return resource.kind === "file"
          ? xmlEscape(resource.content_type ?? "application/octet-stream")
          : undefined;
      case "supportedlock":
        return "<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>";
      case "lockdiscovery":
        return active
          .filter((l) => lockCovers(l, resource.path))
          .map((l) => lockXml(l, l.credential_id === credential))
          .join("");
    }
  }
  return property(resource).find((p) => sameName(p, name))?.value;
}

async function propfind(c: Ctx, store: Store, path: string, active: Lock[]) {
  const depth = c.req.header("Depth") ?? "infinity";
  if (depth === "infinity")
    return new Response(
      '<?xml version="1.0"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>',
      { status: 403, headers: { "Content-Type": "application/xml" } },
    );
  if (depth !== "0" && depth !== "1") throw new DavError(400, "Invalid Depth");
  const document = await parseXml(c.req.raw);
  if (
    document &&
    (!isDav(document, "propfind") || document.children.length < 1 || document.children.length > 2)
  )
    throw new DavError(400, "Invalid PROPFIND");
  const selection = document?.children[0];
  const include = document?.children[1];
  if (include && (!selection || !isDav(selection, "allprop") || !isDav(include, "include")))
    throw new DavError(400, "Invalid PROPFIND include");
  if (selection && !["allprop", "propname", "prop"].some((n) => isDav(selection, n)))
    throw new DavError(400, "Invalid PROPFIND selection");
  const resources = await store.listing(path, depth);

  const credential = c.get("principal").id;
  active = active.filter((l) => withinScope(l.path, c.get("principal").scope));
  return multiStatus(
    resources.map((r) => {
      const all = [...LIVE.map((local) => ({ uri: DAV, local })), ...property(r)].filter(
        (n, i, a) => a.findIndex((x) => sameName(x, n)) === i,
      );
      const requested =
        selection && isDav(selection, "prop")
          ? names(selection.children)
          : [...all, ...(include ? names(include.children) : [])].filter(
              (n, i, a) => a.findIndex((x) => sameName(x, n)) === i,
            );
      const good: string[] = [],
        missing: string[] = [];
      for (const name of requested) {
        const value = valueOf(r, name, active, credential);
        if (value === undefined) {
          if (
            (selection && isDav(selection, "prop")) ||
            include?.children.some((n) => sameName(n, name))
          )
            missing.push(tag(name));
        } else {
          const namesOnly = selection && isDav(selection, "propname");
          const dead = property(r).find((p) => sameName(p, name));
          good.push(!namesOnly && dead?.xml ? dead.xml : tag(name, namesOnly ? "" : value));
        }
      }
      return response(r, [propstat(good, "200 OK"), propstat(missing, "404 Not Found")]);
    }),
  );
}

async function proppatch(c: Ctx, store: Store, resource: Resource, revision: number) {
  const doc = await parseXml(c.req.raw);
  if (!doc || !isDav(doc, "propertyupdate") || !doc.children.length)
    throw new DavError(400, "Invalid PROPPATCH");
  const updates: { name: Name; value?: string; xml?: string; forbidden: boolean }[] = [];
  for (const op of doc.children) {
    if (
      (!isDav(op, "set") && !isDav(op, "remove")) ||
      op.children.length !== 1 ||
      !isDav(op.children[0], "prop")
    )
      throw new DavError(400, "Invalid property update");
    for (const prop of op.children[0].children) {
      // Unknown DAV live properties stay protected; namespace-qualified dead
      // properties retain their complete XML value, not just flattened text.
      const forbidden =
        prop.uri === DAV && (prop.local !== "displayname" || prop.children.length > 0);
      updates.push({
        name: { uri: prop.uri, local: prop.local },
        value: isDav(op, "set") ? xmlEscape(prop.text) : undefined,
        xml:
          isDav(op, "set") && (prop.uri !== DAV || prop.attrs.length > 0)
            ? serializeElement(prop)
            : undefined,
        forbidden,
      });
    }
  }
  if (!updates.length) throw new DavError(400, "Empty property update");
  if (updates.some((u) => u.forbidden))
    return multiStatus([
      response(resource, [
        propstat(
          updates.filter((u) => u.forbidden).map((u) => tag(u.name)),
          "403 Forbidden",
        ),
        propstat(
          updates.filter((u) => !u.forbidden).map((u) => tag(u.name)),
          "424 Failed Dependency",
        ),
      ]),
    ]);
  let properties = property(resource);
  for (const update of updates) {
    properties = properties.filter((p) => !sameName(p, update.name));
    if (update.value !== undefined)
      properties.push({
        ...update.name,
        value: update.value,
        ...(update.xml ? { xml: update.xml } : {}),
      });
  }
  if (new TextEncoder().encode(JSON.stringify(properties)).byteLength > 32768)
    throw new DavError(507, "Property storage limit");
  await store.commit(revision, [
    store.statement(
      "UPDATE dav_resources SET properties=?, modified_at=?, version=? WHERE user_id=? AND id=?",
      JSON.stringify(properties),
      now(),
      id(),
      store.user,
      resource.id,
    ),
  ]);
  return multiStatus([
    response(resource, [
      propstat(
        updates.map((u) => tag(u.name)),
        "200 OK",
      ),
    ]),
  ]);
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
async function download(c: Ctx, resource: Resource) {
  if (resource.kind !== "file") throw new DavError(405, "Use PROPFIND for collections");
  // Check request conditions and the pinned preview version before reading any
  // bytes. That way a stale ETag on a replaced file returns 412 (not 415), and
  // the signature, size limit and response body below all describe the exact
  // same immutable resource version.
  const notModified = checkConditions(c.req.raw, resource, true) === 304;
  const pinnedEtag = c.get("previewEtag");
  if (pinnedEtag !== undefined && pinnedEtag !== etag(resource))
    throw new DavError(412, "If-Match failed");
  let preview: PreviewInfo | null = null;
  if (c.get("previewRequested")) {
    const head = await readPreviewHead(c.env.FILES, resource.object_key!, resource.size);
    if (!head) throw new DavError(503, "Stored object unavailable");
    const name = resource.path.split("/").at(-1) ?? "";
    const info = detectPreview({ name, contentType: resource.content_type }, head);
    if (!info)
      throw new DavError(415, "Preview is not available for this file type", "preview_unsupported");
    const limit = previewLimit(info.kind);
    if (limit !== null && resource.size > limit)
      throw new DavError(413, "File exceeds the preview limit", "preview_limit");
    preview = info;
  }
  const headers = new Headers({
    "Content-Type": preview?.mime ?? resource.content_type ?? "application/octet-stream",
    "Content-Length": String(resource.size),
    ETag: etag(resource),
    "Last-Modified": new Date(resource.modified_at).toUTCString(),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-cache",
    Vary: "Authorization",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": preview ? "inline" : "attachment",
    "Content-Security-Policy": "sandbox",
  });
  if (notModified) {
    headers.delete("Content-Length");
    return new Response(null, { status: 304, headers });
  }
  const requested = c.req.method === "GET" ? c.req.header("Range") : undefined;
  const ifRange = c.req.header("If-Range");
  const usable =
    requested &&
    (!ifRange ||
      ifRange === etag(resource) ||
      (!Number.isNaN(Date.parse(ifRange)) &&
        Math.floor(Date.parse(resource.modified_at) / 1000) <=
          Math.floor(Date.parse(ifRange) / 1000)));
  const range = usable ? rangeOf(requested, resource.size) : null;
  if (usable && !range)
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": "bytes */" + resource.size },
    });
  if (range) {
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${resource.size}`,
    );
    headers.set("Content-Length", String(range.length));
  }
  if (c.req.method === "HEAD") {
    if (!(await c.env.FILES.head(resource.object_key!)))
      throw new DavError(503, "Stored object unavailable");
    return new Response(null, { status: 200, headers });
  }
  const object = await c.env.FILES.get(resource.object_key!, range ? { range } : undefined);
  if (!object) throw new DavError(503, "Stored object unavailable");
  return new Response(object.body, { status: range ? 206 : 200, headers });
}

async function put(
  c: Ctx,
  store: Store,
  resource: Resource | null,
  path: string,
  revision: number,
) {
  if (path === "/" || resource?.kind === "directory")
    throw new DavError(405, "Cannot replace collection with file");
  const parent = await store.parent(path);
  const next = resource ?? store.resource(path, parent, "file");
  const key = store.user + "/" + id();
  const length = c.req.header("Content-Length");
  let declared: number | null = null;
  if (length !== undefined) {
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))
      throw new DavError(400, "Invalid Content-Length", INVALID_CONTENT_LENGTH);
    declared = Number(length);
  }
  const type = c.req.header("Content-Type") || "application/octet-stream";
  if (type.length > 200) throw new DavError(400, "Content type too long");
  if (c.req.header("Content-Range")) throw new DavError(400, "Partial PUT unsupported");
  const body = c.req.raw.body;
  const streaming =
    declared !== null && declared > 0 && body !== null && typeof FixedLengthStream !== "undefined";
  // R2 requires a known-length stream. Positive Content-Length streams when the
  // runtime provides FixedLengthStream; unknown lengths and runtimes without it
  // use the bounded 64 MiB buffer before staging or writing to R2.
  if (!streaming && declared !== null && declared > MAX_BUFFERED_UPLOAD)
    throw new DavError(413, BUFFERED_UPLOAD_MESSAGE, UPLOAD_LIMIT_BUFFERED);
  const oldSize = resource?.size ?? 0;
  const allowance = await store.uploadAllowance(oldSize);
  if (declared !== null && allowance !== null && declared > allowance)
    throw new DavError(507, "Storage quota exceeded");
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  let staged = false;
  let mismatch: DavError | null = null;
  try {
    if (!streaming)
      bytes = await readUploadBounded(
        c.req.raw,
        MAX_BUFFERED_UPLOAD,
        allowance,
        declared,
        isolateUploadBufferBudget,
      );
    await store.stage(key);
    staged = true;
    let stored: R2Object | null;
    if (streaming && declared !== null && body !== null) {
      const stream = new FixedLengthStream(declared);
      let seen = 0;
      // Track the actual byte count so detectable length mismatches return 400
      // instead of surfacing as an opaque storage failure.
      const guard = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > declared) {
            mismatch = new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
            controller.error(mismatch);
            return;
          }
          controller.enqueue(chunk);
        },
        flush(controller) {
          if (seen !== declared) {
            mismatch = new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
            controller.error(mismatch);
          }
        },
      });
      const upload = body.pipeThrough(guard).pipeTo(stream.writable);
      [stored] = await Promise.all([
        c.env.FILES.put(key, stream.readable, { httpMetadata: { contentType: type } }),
        upload,
      ]);
    } else {
      stored = await c.env.FILES.put(key, bytes ?? new Uint8Array(0), {
        httpMetadata: { contentType: type },
      });
    }
    if (!stored) throw new DavError(503, "Object upload failed");
    next.object_key = key;
    next.size = stored.size;
    next.content_type = type;
    next.modified_at = now();
    next.version = id();
    const operation = resource
      ? store.statement(
          "UPDATE dav_resources SET object_key=?,size=?,content_type=?,modified_at=?,version=? WHERE user_id=? AND id=?",
          key,
          next.size,
          type,
          next.modified_at,
          next.version,
          store.user,
          next.id,
        )
      : store.insert(next);
    await store.commit(revision, [operation, store.touch(parent)], id(), key);
    return new Response(null, { status: resource ? 204 : 201, headers: { ETag: etag(next) } });
  } catch (error) {
    if (staged) {
      try {
        await store.requeueRetiredUpload(key);
      } catch {
        /* preserve original failure and durable GC marker */
      }
    }
    if (mismatch) throw mismatch;
    if (error instanceof DavError) throw error;
    if (
      streaming &&
      error instanceof Error &&
      /FixedLengthStream|length mismatch/i.test(error.message)
    )
      throw new DavError(400, "Content length mismatch", CONTENT_LENGTH_MISMATCH);
    throw error;
  } finally {
    if (bytes) releaseUploadBuffer(bytes);
  }
}

async function relocate(
  c: Ctx,
  store: Store,
  resource: Resource,
  path: string,
  revision: number,
  active: Lock[],
  tokens: Map<string, Set<string>>,
) {
  const move = c.req.method === "MOVE";
  const dest = destinationPath(c.req.header("Destination")!, new URL(c.req.url));
  validatePath(dest);
  if (path === "/" || dest === "/" || withinScope(dest, path) || withinScope(path, dest))
    throw new DavError(403, "Overlapping source and destination");
  const depth = c.req.header("Depth") ?? "infinity";
  if ((move && depth !== "infinity") || (!move && depth !== "infinity" && depth !== "0"))
    throw new DavError(400, "Invalid Depth");
  const overwrite = c.req.header("Overwrite") ?? "T";
  if (overwrite !== "T" && overwrite !== "F") throw new DavError(400, "Invalid Overwrite");
  const target = await store.get(dest);
  if (target && overwrite === "F") throw new DavError(412, "Destination exists");
  const parent = await store.parent(dest);
  requireLocks(c, active, tokens, [dest], true);
  requireLocks(c, active, tokens, [parentPath(dest)]);
  if (move) {
    requireLocks(c, active, tokens, [path], true);
    requireLocks(c, active, tokens, [parentPath(path)]);
  }
  const members = depth === "0" ? [resource] : await store.members(path);
  if (target) await store.members(dest);
  for (const member of members) validatePath(dest + member.path.slice(path.length));
  const statements: D1PreparedStatement[] = [];
  if (target) statements.push(store.remove(dest));
  // A destination lock belongs to its URL and remains on the replaced resource.
  // Source locks and overwritten descendant locks cease to apply to removed URLs.
  const clearLocks = (p: string) =>
    store.statement(
      "DELETE FROM dav_locks WHERE user_id=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')",
      store.user,
      p,
      p,
      p,
    );
  if (target)
    statements.push(
      store.statement(
        "DELETE FROM dav_locks WHERE user_id=? AND substr(path,1,length(?)+1)=?||'/'",
        store.user,
        dest,
        dest,
      ),
    );
  if (move) {
    statements.push(
      store.statement(
        "UPDATE dav_resources SET path=?||substr(path,length(?)+1),parent_id=CASE WHEN path=? THEN ? ELSE parent_id END,version=lower(hex(randomblob(16))) WHERE user_id=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')",
        dest,
        path,
        path,
        parent.id,
        store.user,
        path,
        path,
        path,
      ),
    );
    statements.push(clearLocks(path), store.touch(await store.get(parentPath(path))));
  } else {
    const copied = new Map<string, string>();
    const copies: Resource[] = [];
    for (const r of members) {
      const newId = id();
      const parentId = r.id === resource.id ? parent.id : copied.get(r.parent_id!);
      if (!parentId) throw new DavError(503, "Invalid directory hierarchy");
      copies.push({
        ...r,
        id: newId,
        parent_id: parentId,
        path: dest + r.path.slice(path.length),
        created_at: now(),
        version: id(),
      });
      copied.set(r.id, newId);
    }
    statements.push(...store.insertMany(copies));
  }
  statements.push(store.touch(parent));
  await store.commit(revision, statements);
  return new Response(null, { status: target ? 204 : 201 });
}

async function lock(
  c: Ctx,
  store: Store,
  path: string,
  resource: Resource | null,
  revision: number,
  active: Lock[],
  tokens: Map<string, Set<string>>,
) {
  const timeout = c.req.header("Timeout") ?? "Second-3600";
  const requested = timeout
    .split(",")
    .map((value) => value.trim())
    .find((value) => /^Second-[0-9]+$/i.test(value) || /^Infinite$/i.test(value));
  const seconds =
    requested && /^Second-/i.test(requested)
      ? Math.max(1, Math.min(3600, Number(requested.slice(7))))
      : 3600;
  const expires = Date.now() + seconds * 1000;
  const doc = await parseXml(c.req.raw);
  let record: Lock;
  if (!doc) {
    const submitted = parseIf(c.req.raw, path).flatMap((list) =>
      list.terms.filter((term) => term.type === "token" && !term.not),
    );
    const existing = active.find(
      (l) =>
        lockCovers(l, path) &&
        withinScope(l.path, c.get("principal").scope) &&
        l.credential_id === c.get("principal").id &&
        [...tokens].some(([target, set]) => lockCovers(l, target) && set.has(l.token)),
    );
    if (submitted.length !== 1 || !existing)
      throw new DavError(412, "Lock refresh requires one matching token");
    record = { ...existing, expires_at: expires };
    await store.commit(revision, [
      store.statement(
        "UPDATE dav_locks SET expires_at=? WHERE user_id=? AND token=?",
        expires,
        store.user,
        record.token,
      ),
    ]);
  } else {
    if (
      !isDav(doc, "lockinfo") ||
      doc.children.filter((e) => isDav(e, "lockscope")).length !== 1 ||
      doc.children.filter((e) => isDav(e, "locktype")).length !== 1 ||
      doc.children.filter((e) => isDav(e, "owner")).length > 1 ||
      !doc.children.some(
        (e) =>
          isDav(e, "lockscope") && e.children.length === 1 && isDav(e.children[0], "exclusive"),
      ) ||
      !doc.children.some(
        (e) => isDav(e, "locktype") && e.children.length === 1 && isDav(e.children[0], "write"),
      )
    )
      throw new DavError(400, "Only exclusive write locks supported");
    const depth = c.req.header("Depth") ?? "infinity";
    if (depth !== "0" && depth !== "infinity") throw new DavError(400, "Invalid lock depth");
    const conflict = active.find((l) => lockCovers(l, path));
    if (conflict) throw new LockProtocolError(423, "Conflicting lock", "no-conflicting-lock");
    const descendant =
      depth === "infinity" ? active.find((l) => withinScope(l.path, path)) : undefined;
    if (descendant) {
      const target = xmlEscape(
        href({ path: descendant.path, kind: descendant.root_kind ?? "file" }),
      );
      return multiStatus([
        `<D:response><D:href>${target}</D:href><D:status>HTTP/1.1 423 Locked</D:status><D:error><D:no-conflicting-lock/></D:error></D:response>`,
        `<D:response><D:href>${xmlEscape(href({ path, kind: resource?.kind ?? "directory" }))}</D:href><D:status>HTTP/1.1 424 Failed Dependency</D:status></D:response>`,
      ]);
    }
    const owner = doc.children.find((e) => isDav(e, "owner"));
    const ownerXml = owner ? serializeElement(owner) : null;
    if (ownerXml && new TextEncoder().encode(ownerXml).byteLength > 16384)
      throw new DavError(413, "Lock owner metadata too large");
    record = {
      token: "opaquelocktoken:" + id(),
      credential_id: c.get("principal").id,
      path,
      depth,
      expires_at: expires,
      root_kind: resource?.kind ?? "file",
      owner_xml: ownerXml,
    };
    const statements: D1PreparedStatement[] = [];
    let uploadKey: string | undefined;
    try {
      if (!resource) {
        requireLocks(c, active, tokens, [parentPath(path)]);
        const parent = await store.parent(path);
        const file = store.resource(path, parent, "file");
        const key = store.user + "/" + id();
        uploadKey = key;
        await store.stage(key);
        const object = await c.env.FILES.put(key, new Uint8Array(0));
        if (!object) throw new DavError(503, "Lock resource upload failed");
        file.object_key = key;
        file.content_type = "application/octet-stream";
        statements.push(store.insert(file), store.touch(parent));
      }
      statements.push(
        store.statement(
          "INSERT INTO dav_locks(token,user_id,credential_id,path,depth,expires_at,owner_xml) VALUES (?,?,?,?,?,?,?)",
          record.token,
          store.user,
          record.credential_id,
          path,
          record.depth,
          expires,
          record.owner_xml ?? null,
        ),
      );
      await store.commit(revision, statements, id(), uploadKey);
    } catch (error) {
      if (uploadKey) {
        try {
          await store.requeueRetiredUpload(uploadKey);
        } catch {
          /* durable GC marker retained */
        }
      }
      throw error;
    }
  }
  return new Response(
    `<?xml version="1.0"?><D:prop xmlns:D="DAV:"><D:lockdiscovery>${lockXml(record, true)}</D:lockdiscovery></D:prop>`,
    {
      status: !doc || resource ? 200 : 201,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "no-store",
        ...(doc ? { "Lock-Token": "<" + record.token + ">" } : {}),
        Timeout: "Second-" + seconds,
      },
    },
  );
}

async function classifyConflict(c: Ctx): Promise<DavError> {
  // We only get here when receipt lookup conclusively showed our transaction did not
  // commit and another revision won. Do not retry a consumed request body.
  const path = c.get("resourcePath");
  const store = new Store(
    c.env.DB,
    c.get("principal").userId,
    c.get("operationGuard") ?? credentialGuard(c.get("principal")),
  );
  try {
    const resource = await store.get(path);
    const conditional = checkConditions(c.req.raw, resource);
    if (conditional) return new DavError(conditional, "Request precondition failed");
    const active = await locks(store);
    const tokens = await checkedTokens(c, store, active, path);
    const method = c.req.method;
    if (method === "COPY" || method === "MOVE") {
      const target = destinationPath(c.req.header("Destination")!, new URL(c.req.url));
      if (c.req.header("Overwrite") === "F" && (await store.get(target)))
        return new DavError(412, "Destination exists");
      requireLocks(c, active, tokens, [target], true);
      requireLocks(c, active, tokens, [parentPath(target)]);
      if (method === "MOVE") {
        requireLocks(c, active, tokens, [path], true);
        requireLocks(c, active, tokens, [parentPath(path)]);
      }
    } else if (method === "LOCK") {
      if (
        active.some(
          (l) =>
            lockCovers(l, path) ||
            ((c.req.header("Depth") ?? "infinity") === "infinity" && withinScope(l.path, path)),
        ) &&
        ![...tokens.values()].some((set) => set.size)
      )
        return new LockProtocolError(423, "Resource locked", "no-conflicting-lock");
    } else if (method !== "UNLOCK") {
      requireLocks(c, active, tokens, [path], method === "DELETE");
      if (method === "DELETE" || method === "MKCOL" || (method === "PUT" && !resource))
        requireLocks(c, active, tokens, [parentPath(path)]);
    }
    return new ConcurrentChangeError();
  } catch (error) {
    if (error instanceof DavError) return error;
    return new DavError(503, "Conflict state unavailable; refresh before retrying");
  }
}

export async function handleDav(c: Ctx) {
  try {
    const path = c.get("resourcePath");
    validatePath(path);
    if (c.req.method === "OPTIONS")
      return new Response(null, {
        status: 200,
        headers: {
          Allow:
            c.get("principal").permission === "write" ? METHODS : "OPTIONS, PROPFIND, GET, HEAD",
          DAV: c.get("principal").permission === "write" ? "1, 2" : "1",
          "MS-Author-Via": "DAV",
          "Cache-Control": "no-store",
          Vary: "Authorization",
        },
      });
    const store = new Store(
      c.env.DB,
      c.get("principal").userId,
      c.get("operationGuard") ?? credentialGuard(c.get("principal")),
    );
    await store.checkAccess();
    await store.initialize();
    const revision = await store.revision();
    const resource = await store.get(path);
    const method = c.req.method;
    const active = await locks(store);
    const tokens = await checkedTokens(c, store, active, path);
    if (method === "GET" || method === "HEAD" || method === "PROPFIND") {
      if (method === "PROPFIND") return await propfind(c, store, path, active);
      if (!resource) throw new DavError(404, "Resource not found");
      return await download(c, resource);
    }
    const conditional = checkConditions(c.req.raw, resource);
    if (conditional) throw new DavError(conditional, "Request precondition failed");
    if (method === "LOCK") return await lock(c, store, path, resource, revision, active, tokens);
    if (method === "UNLOCK") {
      const token = c.req.header("Lock-Token");
      const existing = active.find(
        (l) =>
          lockCovers(l, path) &&
          withinScope(l.path, c.get("principal").scope) &&
          l.credential_id === c.get("principal").id &&
          token === "<" + l.token + ">",
      );
      if (!existing)
        throw new LockProtocolError(
          409,
          "Lock token not applicable",
          "lock-token-matches-request-uri",
        );
      await store.commit(revision, [
        store.statement(
          "DELETE FROM dav_locks WHERE user_id=? AND token=?",
          store.user,
          existing.token,
        ),
      ]);
      return new Response(null, { status: 204 });
    }
    if (method === "COPY" || method === "MOVE") {
      if (!resource) throw new DavError(404, "Source missing");
      return await relocate(c, store, resource, path, revision, active, tokens);
    }
    requireLocks(c, active, tokens, [path], method === "DELETE");
    if (method === "DELETE" || method === "MKCOL" || (method === "PUT" && !resource))
      requireLocks(c, active, tokens, [parentPath(path)]);
    if (method === "PUT") return await put(c, store, resource, path, revision);
    if (method === "MKCOL") {
      if (resource) throw new DavError(405, "Resource already exists");
      if ((await readBounded(c.req.raw, 65536)).length)
        throw new DavError(415, "MKCOL body unsupported");
      const parent = await store.parent(path);
      await store.commit(revision, [
        store.insert(store.resource(path, parent, "directory")),
        store.touch(parent),
      ]);
      return new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      if (!resource) throw new DavError(404, "Resource missing");
      if (path === "/") throw new DavError(403, "Cannot delete root");
      if (c.req.header("Depth") && c.req.header("Depth") !== "infinity")
        throw new DavError(400, "DELETE only supports infinity depth");
      await store.members(path);
      await store.commit(revision, [
        store.remove(path),
        store.statement(
          "DELETE FROM dav_locks WHERE user_id=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')",
          store.user,
          path,
          path,
          path,
        ),
        store.touch(await store.get(parentPath(path))),
      ]);
      return new Response(null, { status: 204 });
    }
    if (method === "PROPPATCH") {
      if (!resource) throw new DavError(404, "Resource missing");
      return await proppatch(c, store, resource, revision);
    }
    return new Response(null, { status: 405, headers: { Allow: METHODS } });
  } catch (error) {
    const failure = error instanceof ConcurrentChangeError ? await classifyConflict(c) : error;
    if (failure instanceof LockProtocolError && !c.get("operationGuard")) {
      const hrefs = failure.paths.map((path) => `<D:href>${xmlEscape(path)}</D:href>`).join("");
      return new Response(
        `<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:${failure.condition}>${hrefs}</D:${failure.condition}><D:responsedescription>${xmlEscape(failure.message)}</D:responsedescription></D:error>`,
        {
          status: failure.status,
          headers: {
            "Content-Type": "application/xml; charset=utf-8",
            "Cache-Control": "no-store",
          },
        },
      );
    }
    if (failure instanceof DavError) {
      const headers: Record<string, string> = {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (failure.code) headers["X-Davora-Error"] = failure.code;
      return new Response(failure.message, { status: failure.status, headers });
    }
    // Never expose storage errors, which can contain database or object identifiers.
    return c.text("Storage or service unavailable", 503);
  }
}
