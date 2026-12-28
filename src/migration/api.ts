import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { AppEnv } from "../auth/middleware.ts";
import { requireWebAdmin, requireWebSession } from "../auth/session.ts";
import {
  ObjectInsufficientStorageError,
  ObjectStreamLengthError,
  type MetadataDatabase,
  type ObjectStorage,
} from "../storage/types.ts";
import {
  applyMetadataStatements,
  computeMetadataSummary,
  manifestDigest,
  METADATA_FORMAT,
  snapshotMetadata,
  validObjectKey,
  validateManifest,
  validateMetadataDocument,
  type ArchiveManifest,
  type ArchiveObject,
  type MetadataDocument,
} from "./format.ts";
import { hashStreamHex, Sha256, sha256Hex } from "./sha256.ts";
import { readMigrationFreeze } from "./state.ts";

const METADATA_CHUNK = 200_000;

type SessionRow = {
  id: string;
  manifest: string;
  manifestSha256: string;
  metadataVerified: number;
  status: string;
  createdAt: string;
  updatedAt: string;
};

type SummaryRow = {
  id: string;
  manifest: string;
  manifestSha256: string;
  metadataVerified: number;
  status: string;
  createdAt: string;
  updatedAt: string;
  uploadedCount: number;
};

const sessionSelect =
  "SELECT id,manifest,manifest_sha256 AS manifestSha256,metadata_verified AS metadataVerified,status,created_at AS createdAt,updated_at AS updatedAt FROM import_sessions";

async function loadSession(db: MetadataDatabase, id: string): Promise<SessionRow | null> {
  if (!/^[a-f0-9-]{16,64}$/i.test(id)) return null;
  return db
    .prepare(sessionSelect + " WHERE id=?")
    .bind(id)
    .first<SessionRow>();
}

function sessionSummary(row: SummaryRow | SessionRow, objectCount: number, uploadedCount: number) {
  return {
    id: row.id,
    manifestSha256: row.manifestSha256,
    status: row.status,
    metadataVerified: Boolean(row.metadataVerified),
    objectCount,
    uploadedCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseStoredManifest(session: SessionRow): ArchiveManifest | null {
  try {
    const result = validateManifest(JSON.parse(session.manifest));
    return result.manifest ?? null;
  } catch {
    return null;
  }
}

async function readBodyBytes(
  request: Request,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; error?: "too_large" }> {
  const declared = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {});
    return { bytes: new Uint8Array(0), error: "too_large" };
  }
  const reader = request.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), error: "too_large" };
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readJsonRequest(
  c: Context<AppEnv>,
  maxBytes: number,
): Promise<{ value?: Record<string, unknown>; status?: number; code?: string; error?: string }> {
  const { bytes, error } = await readBodyBytes(c.req.raw, maxBytes);
  if (error) return { status: 413, code: "body_too_large", error: "Request body too large" };
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { status: 400, code: "invalid_json", error: "Expected a JSON object" };
    return { value: value as Record<string, unknown> };
  } catch {
    return { status: 400, code: "invalid_json", error: "Invalid JSON body" };
  }
}

async function targetFreshness(db: MetadataDatabase) {
  const row = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM users WHERE role='admin' AND disabled_at IS NULL) AS admins,
        (SELECT COUNT(*) FROM dav_resources) AS resources,
        (SELECT COUNT(*) FROM dav_resources WHERE kind='file' OR path<>'/') AS userResources,
        (SELECT COUNT(*) FROM credentials) AS credentials,
        (SELECT COUNT(*) FROM directory_grants) AS grants,
        (SELECT COUNT(*) FROM public_shares) AS shares,
        (SELECT COUNT(*) FROM dav_uploads) AS uploads,
        (SELECT COUNT(*) FROM dav_commits) AS commits,
        (SELECT COUNT(*) FROM instance_setup) AS setup`,
    )
    .first<{
      users: number;
      admins: number;
      resources: number;
      userResources: number;
      credentials: number;
      grants: number;
      shares: number;
      uploads: number;
      commits: number;
      setup: number;
    }>();
  if (!row) return false;
  return (
    row.users === 1 &&
    row.admins === 1 &&
    row.resources === 1 &&
    row.userResources === 0 &&
    row.credentials === 0 &&
    row.grants === 0 &&
    row.shares === 0 &&
    row.uploads === 0 &&
    row.commits === 0 &&
    row.setup === 1
  );
}

async function receiveObject(
  files: ObjectStorage,
  entry: ArchiveObject,
  body: ReadableStream<Uint8Array> | null,
): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  const putOptions = entry.contentType ? { contentType: entry.contentType } : undefined;
  if (entry.size === 0) {
    const reader = body?.getReader();
    let bytes = 0;
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 0) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (bytes !== 0)
      return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
    if (entry.sha256 !== sha256Hex(new Uint8Array(0)))
      return {
        ok: false,
        status: 422,
        code: "checksum_mismatch",
        error: "Object checksum mismatch",
      };
    try {
      await files.put(entry.key, new Uint8Array(0), putOptions);
    } catch (error) {
      return mapStorageError(error);
    }
    return { ok: true };
  }
  if (files.canStreamKnownLength()) {
    const hasher = new Sha256();
    let total = 0;
    let sourceError: Error | null = null;
    let hashed: ReadableStream<Uint8Array>;
    if (!body) {
      return { ok: false, status: 400, code: "size_mismatch", error: "Missing request body" };
    }
    hashed = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > entry.size) {
            sourceError = new Error("Object size mismatch");
            controller.error(sourceError);
            return;
          }
          hasher.update(chunk);
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      const meta = await files.putStream(entry.key, hashed, entry.size, putOptions);
      if (!meta || meta.size !== entry.size) {
        await files.delete(entry.key).catch(() => {});
        return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
      }
    } catch (error) {
      await files.delete(entry.key).catch(() => {});
      if (sourceError)
        return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
      if (
        error instanceof ObjectStreamLengthError ||
        /size mismatch|length mismatch/i.test(String(error))
      )
        return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
      const mapped = mapStorageError(error);
      if (!mapped.ok) return mapped;
    }
    if (total !== entry.size)
      return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
    if (hasher.hex() !== entry.sha256) {
      await files.delete(entry.key).catch(() => {});
      return {
        ok: false,
        status: 422,
        code: "checksum_mismatch",
        error: "Object checksum mismatch",
      };
    }
    return { ok: true };
  }
  const reader = body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > entry.size) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
        }
        chunks.push(chunk.value);
      }
    } catch (error) {
      const mapped = mapStorageError(error);
      if (!mapped.ok) return mapped;
    } finally {
      reader.releaseLock();
    }
  }
  if (total !== entry.size)
    return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
  const bytes = concatBytes(chunks);
  if (sha256Hex(bytes) !== entry.sha256)
    return { ok: false, status: 422, code: "checksum_mismatch", error: "Object checksum mismatch" };
  try {
    const meta = await files.put(entry.key, bytes, putOptions);
    if (!meta || meta.size !== entry.size) {
      await files.delete(entry.key).catch(() => {});
      return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
    }
  } catch (error) {
    return mapStorageError(error);
  }
  return { ok: true };
}

function mapStorageError(error: unknown): {
  ok: false;
  status: number;
  code: string;
  error: string;
} {
  if (error instanceof ObjectInsufficientStorageError)
    return { ok: false, status: 507, code: "storage_unavailable", error: "Insufficient storage" };
  if (error instanceof ObjectStreamLengthError)
    return { ok: false, status: 400, code: "size_mismatch", error: "Object size mismatch" };
  return {
    ok: false,
    status: 503,
    code: "upload_interrupted",
    error: "Object upload interrupted; retry the same object",
  };
}

export const migrationAdmin = new Hono<AppEnv>();
migrationAdmin.use("*", requireWebSession, requireWebAdmin);
migrationAdmin.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  return next();
});

migrationAdmin.get("/status", async (c) => {
  const db = getRuntime(c).db;
  const freeze = await readMigrationFreeze(db);
  let session = null;
  if (freeze?.kind === "import" && freeze.reference_id) {
    const row = await loadSession(db, freeze.reference_id);
    if (row) {
      const manifest = parseStoredManifest(row);
      const count = await db
        .prepare("SELECT COUNT(*) AS count FROM import_objects WHERE session_id=?")
        .bind(row.id)
        .first<number>("count");
      session = sessionSummary(row, manifest?.objects.length ?? 0, count ?? 0);
    }
  }
  return c.json({
    frozen: Boolean(freeze),
    freeze: freeze
      ? {
          kind: freeze.kind,
          referenceId: freeze.reference_id,
          startedAt: freeze.created_at,
        }
      : null,
    importSession: session,
  });
});

migrationAdmin.post("/freeze", async (c) => {
  const parsed = await readJsonRequest(c, 8192);
  if (parsed.error) return c.json({ error: parsed.error, code: parsed.code }, parsed.status as 400);
  const kind = parsed.value?.kind ?? "export";
  if (kind !== "export")
    return c.json({ error: "Only export freezes can be created here", code: "invalid_kind" }, 400);
  const db = getRuntime(c).db;
  const existing = await readMigrationFreeze(db);
  if (existing)
    return c.json(
      {
        error: "Writes are already paused for migration",
        code: "already_frozen",
        freeze: {
          kind: existing.kind,
          referenceId: existing.reference_id,
          startedAt: existing.created_at,
        },
      },
      409,
    );
  const now = new Date().toISOString();
  try {
    await db
      .prepare(
        "INSERT INTO migration_freeze(id,token,kind,reference_id,actor_id,created_at) VALUES(1,?,'export',NULL,?,?)",
      )
      .bind(crypto.randomUUID(), c.get("webPrincipal").id, now)
      .run();
  } catch {
    return c.json(
      { error: "Writes are already paused for migration", code: "already_frozen" },
      409,
    );
  }
  return c.json(
    { frozen: true, freeze: { kind: "export", referenceId: null, startedAt: now } },
    201,
  );
});

migrationAdmin.post("/unfreeze", async (c) => {
  const db = getRuntime(c).db;
  const freeze = await readMigrationFreeze(db);
  if (!freeze) return c.json({ frozen: false, freeze: null });
  if (freeze.kind === "import") {
    const session = freeze.reference_id ? await loadSession(db, freeze.reference_id) : null;
    if (session)
      return c.json(
        {
          error: "Cancel the active import session before unfreezing",
          code: "active_import",
          sessionId: freeze.reference_id,
        },
        409,
      );
  }
  await db
    .prepare("DELETE FROM migration_freeze WHERE id=1 AND kind=? AND reference_id IS ?")
    .bind(freeze.kind, freeze.reference_id)
    .run();
  return c.json({ frozen: false, freeze: null });
});

migrationAdmin.get("/export/snapshot", async (c) => {
  const db = getRuntime(c).db;
  const freeze = await readMigrationFreeze(db);
  if (!freeze || freeze.kind !== "export")
    return c.json({ error: "Export freeze required", code: "not_frozen" }, 409);
  const doc = await snapshotMetadata(db);
  return new Response(JSON.stringify(doc), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
});

migrationAdmin.get("/export/object", async (c) => {
  const runtime = getRuntime(c);
  const freeze = await readMigrationFreeze(runtime.db);
  if (!freeze || freeze.kind !== "export")
    return c.json({ error: "Export freeze required", code: "not_frozen" }, 409);
  const key = c.req.query("key") ?? "";
  if (!validObjectKey(key))
    return c.json({ error: "Invalid object key", code: "invalid_object_key" }, 400);
  const referenced = await runtime.db
    .prepare("SELECT 1 FROM dav_resources WHERE object_key=? AND kind='file' LIMIT 1")
    .bind(key)
    .first();
  if (!referenced)
    return c.json(
      { error: "Object not referenced by metadata", code: "object_not_referenced" },
      404,
    );
  const object = await runtime.files.get(key);
  if (!object) return c.json({ error: "Object content missing", code: "object_missing" }, 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Davora-Object-Size": String(object.size),
    },
  });
});

migrationAdmin.post("/import/sessions", async (c) => {
  const parsed = await readJsonRequest(c, 32 * 1024 * 1024);
  if (parsed.error)
    return c.json({ error: parsed.error, code: parsed.code }, parsed.status as 400 | 413);
  const validated = validateManifest(parsed.value?.manifest);
  if (!validated.manifest)
    return c.json(
      { error: "Invalid archive manifest", code: "manifest_invalid", details: validated.errors },
      422,
    );
  const manifest = validated.manifest;
  const digest = manifestDigest(manifest);
  const db = getRuntime(c).db;
  const existing = await readMigrationFreeze(db);
  if (existing) {
    if (existing.kind === "import" && existing.reference_id) {
      const session = await loadSession(db, existing.reference_id);
      if (session && session.manifestSha256 === digest)
        return c.json(
          {
            error: "Import session already in progress; resume it instead",
            code: "import_in_progress",
            sessionId: session.id,
            manifestSha256: digest,
            resumable: true,
          },
          409,
        );
    }
    return c.json(
      {
        error: "Writes are already paused by another migration operation",
        code: existing.kind === "export" ? "frozen_by_export" : "frozen_by_other_import",
      },
      409,
    );
  }
  const notFresh = () =>
    c.json(
      {
        error: "Target instance already contains user data; import only into a fresh instance",
        code: "target_not_empty",
      },
      409,
    );
  if (!(await targetFreshness(db))) return notFresh();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const freshSql = `(SELECT COUNT(*) FROM users)=1
    AND (SELECT COUNT(*) FROM users WHERE role='admin' AND disabled_at IS NULL)=1
    AND (SELECT COUNT(*) FROM dav_resources)=1
    AND (SELECT COUNT(*) FROM dav_resources WHERE kind='file' OR path<>'/')=0
    AND (SELECT COUNT(*) FROM credentials)=0
    AND (SELECT COUNT(*) FROM directory_grants)=0
    AND (SELECT COUNT(*) FROM public_shares)=0
    AND (SELECT COUNT(*) FROM dav_uploads)=0
    AND (SELECT COUNT(*) FROM dav_commits)=0
    AND (SELECT COUNT(*) FROM instance_setup)=1`;
  let created: { meta: { changes: number } }[];
  try {
    // Freshness, freeze acquisition and session creation are one write
    // transaction: a concurrent mutation either commits before it (freshness
    // fails and nothing is created) or is fenced by the freeze triggers below.
    created = await db.batch([
      db
        .prepare(
          `INSERT INTO migration_freeze(id,token,kind,reference_id,actor_id,created_at)
           SELECT 1,?,'import',?,?,?
           WHERE NOT EXISTS(SELECT 1 FROM migration_freeze WHERE id=1) AND ${freshSql}`,
        )
        .bind(crypto.randomUUID(), id, c.get("webPrincipal").id, now),
      db
        .prepare(
          `INSERT INTO import_sessions(id,manifest,manifest_sha256,metadata_verified,status,created_at,updated_at)
           SELECT ?,?,?,0,'uploading',?,?
           WHERE EXISTS(SELECT 1 FROM migration_freeze WHERE id=1 AND kind='import' AND reference_id=?)`,
        )
        .bind(id, JSON.stringify(manifest), digest, now, now, id),
    ]);
  } catch {
    const raced = await readMigrationFreeze(db);
    if (raced)
      return c.json({ error: "Another migration operation started", code: "already_frozen" }, 409);
    throw new Error("Unable to create import session");
  }
  if (created[0]?.meta.changes !== 1 || created[1]?.meta.changes !== 1) {
    const raced = await readMigrationFreeze(db);
    if (raced) {
      if (raced.kind === "import" && raced.reference_id) {
        const session = await loadSession(db, raced.reference_id);
        if (session && session.manifestSha256 === digest)
          return c.json(
            {
              error: "Import session already in progress; resume it instead",
              code: "import_in_progress",
              sessionId: session.id,
              manifestSha256: digest,
              resumable: true,
            },
            409,
          );
      }
      return c.json(
        {
          error: "Writes are already paused by another migration operation",
          code: raced.kind === "export" ? "frozen_by_export" : "frozen_by_other_import",
        },
        409,
      );
    }
    return notFresh();
  }
  return c.json(
    {
      session: {
        id,
        manifestSha256: digest,
        status: "uploading",
        metadataVerified: false,
        objectCount: manifest.objects.length,
        uploadedCount: 0,
        createdAt: now,
        updatedAt: now,
      },
    },
    201,
  );
});

migrationAdmin.get("/import/sessions", async (c) => {
  const db = getRuntime(c).db;
  const { results } = await db
    .prepare(
      `SELECT s.id,s.manifest,s.manifest_sha256 AS manifestSha256,s.metadata_verified AS metadataVerified,s.status,s.created_at AS createdAt,s.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM import_objects o WHERE o.session_id=s.id) AS uploadedCount
       FROM import_sessions s ORDER BY s.created_at,s.id`,
    )
    .all<SummaryRow>();
  return c.json({
    sessions: results.map((row) => {
      let objectCount = 0;
      try {
        objectCount = validateManifest(JSON.parse(row.manifest)).manifest?.objects.length ?? 0;
      } catch {
        objectCount = 0;
      }
      return sessionSummary(row, objectCount, row.uploadedCount);
    }),
  });
});

migrationAdmin.get("/import/sessions/:id", async (c) => {
  const db = getRuntime(c).db;
  const session = await loadSession(db, c.req.param("id"));
  if (!session)
    return c.json({ error: "Import session not found", code: "session_not_found" }, 404);
  const manifest = parseStoredManifest(session);
  if (!manifest)
    return c.json({ error: "Stored manifest is invalid", code: "manifest_corrupt" }, 500);
  const { results } = await db
    .prepare("SELECT object_key FROM import_objects WHERE session_id=? ORDER BY object_key")
    .bind(session.id)
    .all<{ object_key: string }>();
  return c.json({
    session: {
      ...sessionSummary(session, manifest.objects.length, results.length),
      uploadedKeys: results.map((row) => row.object_key),
    },
  });
});

migrationAdmin.put("/import/sessions/:id/objects", async (c) => {
  const runtime = getRuntime(c);
  const db = runtime.db;
  const session = await loadSession(db, c.req.param("id"));
  if (!session)
    return c.json({ error: "Import session not found", code: "session_not_found" }, 404);
  const manifest = parseStoredManifest(session);
  if (!manifest)
    return c.json({ error: "Stored manifest is invalid", code: "manifest_corrupt" }, 500);
  const key = c.req.query("key") ?? "";
  const entry = manifest.objects.find((item) => item.key === key);
  if (!validObjectKey(key) || !entry) {
    await c.req.raw.body?.cancel().catch(() => {});
    return c.json(
      { error: "Object is not listed in the import manifest", code: "object_not_in_manifest" },
      404,
    );
  }
  const received = await receiveObject(runtime.files, entry, c.req.raw.body);
  if (!received.ok)
    return c.json(
      { error: received.error, code: received.code },
      received.status as 400 | 422 | 503 | 507,
    );
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO import_objects(session_id,object_key,size,sha256,uploaded_at) VALUES(?,?,?,?,?) ON CONFLICT(session_id,object_key) DO UPDATE SET size=excluded.size,sha256=excluded.sha256,uploaded_at=excluded.uploaded_at",
      )
      .bind(session.id, key, entry.size, entry.sha256, now),
    db.prepare("UPDATE import_sessions SET updated_at=? WHERE id=?").bind(now, session.id),
  ]);
  return c.json({ key, size: entry.size, sha256: entry.sha256, uploaded: true });
});

migrationAdmin.put("/import/sessions/:id/metadata", async (c) => {
  const db = getRuntime(c).db;
  const session = await loadSession(db, c.req.param("id"));
  if (!session)
    return c.json({ error: "Import session not found", code: "session_not_found" }, 404);
  const manifest = parseStoredManifest(session);
  if (!manifest)
    return c.json({ error: "Stored manifest is invalid", code: "manifest_corrupt" }, 500);
  const maxBytes = Math.max(manifest.metadata.bytes, 0);
  const { bytes, error } = await readBodyBytes(
    c.req.raw,
    Math.min(maxBytes + 1, 512 * 1024 * 1024),
  );
  if (error) return c.json({ error: "Metadata body too large", code: "metadata_too_large" }, 413);
  if (bytes.byteLength !== manifest.metadata.bytes)
    return c.json(
      {
        error: "Metadata byte length does not match the manifest",
        code: "metadata_checksum_mismatch",
      },
      422,
    );
  if (sha256Hex(bytes) !== manifest.metadata.sha256)
    return c.json(
      {
        error: "Metadata checksum does not match the manifest",
        code: "metadata_checksum_mismatch",
      },
      422,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return c.json({ error: "Metadata is not valid UTF-8 JSON", code: "metadata_invalid" }, 422);
  }
  const validated = validateMetadataDocument(parsed, manifest);
  if (!validated.doc)
    return c.json(
      { error: "Metadata preflight failed", code: "metadata_invalid", details: validated.errors },
      422,
    );
  const text = new TextDecoder("utf-8").decode(bytes);
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(text.length, offset + METADATA_CHUNK);
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff && end < text.length) end++;
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  if (chunks.length === 0) chunks.push("");
  const now = new Date().toISOString();
  const statements = [
    db.prepare("DELETE FROM import_metadata WHERE session_id=?").bind(session.id),
    ...chunks.map((chunk, index) =>
      db
        .prepare("INSERT INTO import_metadata(session_id,chunk,data) VALUES(?,?,?)")
        .bind(session.id, index, chunk),
    ),
    db
      .prepare("UPDATE import_sessions SET metadata_verified=1,updated_at=? WHERE id=?")
      .bind(now, session.id),
  ];
  await db.batch(statements);
  return c.json({
    verified: true,
    metadataSha256: manifest.metadata.sha256,
    stats: computeMetadataSummary(validated.doc),
  });
});

async function loadStoredMetadata(db: MetadataDatabase, sessionId: string): Promise<string | null> {
  const { results } = await db
    .prepare("SELECT data FROM import_metadata WHERE session_id=? ORDER BY chunk")
    .bind(sessionId)
    .all<{ data: string }>();
  if (results.length === 0) return null;
  return results.map((row) => row.data).join("");
}

migrationAdmin.post("/import/sessions/:id/finalize", async (c) => {
  const runtime = getRuntime(c);
  const db = runtime.db;
  const session = await loadSession(db, c.req.param("id"));
  if (!session)
    return c.json({ error: "Import session not found", code: "session_not_found" }, 404);
  const manifest = parseStoredManifest(session);
  if (!manifest)
    return c.json({ error: "Stored manifest is invalid", code: "manifest_corrupt" }, 500);
  if (session.status !== "uploading")
    return c.json(
      { error: "Import session is not awaiting finalization", code: "invalid_state" },
      409,
    );
  if (!session.metadataVerified)
    return c.json(
      { error: "Metadata must be uploaded before finalization", code: "metadata_missing" },
      409,
    );
  const metadataText = await loadStoredMetadata(db, session.id);
  if (metadataText === null)
    return c.json(
      { error: "Metadata must be uploaded before finalization", code: "metadata_missing" },
      409,
    );
  const metadataBytes = new TextEncoder().encode(metadataText);
  if (
    metadataBytes.byteLength !== manifest.metadata.bytes ||
    sha256Hex(metadataBytes) !== manifest.metadata.sha256
  )
    return c.json(
      { error: "Stored metadata checksum mismatch", code: "metadata_checksum_mismatch" },
      422,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataText);
  } catch {
    return c.json({ error: "Stored metadata is invalid JSON", code: "metadata_invalid" }, 422);
  }
  const validated = validateMetadataDocument(parsed, manifest);
  if (!validated.doc)
    return c.json(
      { error: "Metadata preflight failed", code: "metadata_invalid", details: validated.errors },
      422,
    );
  const doc: MetadataDocument = validated.doc;
  const { results: uploadedRows } = await db
    .prepare("SELECT object_key,size,sha256 FROM import_objects WHERE session_id=?")
    .bind(session.id)
    .all<{ object_key: string; size: number; sha256: string }>();
  const uploaded = new Map(uploadedRows.map((row) => [row.object_key, row]));
  const missing = manifest.objects
    .filter((entry) => {
      const row = uploaded.get(entry.key);
      return !row || row.size !== entry.size || row.sha256 !== entry.sha256;
    })
    .map((entry) => entry.key);
  if (missing.length > 0)
    return c.json(
      {
        error: "Some manifest objects have not been uploaded",
        code: "objects_incomplete",
        missing: missing.slice(0, 50),
        missingCount: missing.length,
      },
      409,
    );
  const verificationErrors: string[] = [];
  const failedKeys: string[] = [];
  for (const entry of manifest.objects) {
    let failed = false;
    const head = await runtime.files.head(entry.key);
    if (!head || head.size !== entry.size) {
      verificationErrors.push(`Object ${entry.key} is missing or has the wrong size`);
      failed = true;
    } else {
      const object = await runtime.files.get(entry.key);
      if (!object) {
        verificationErrors.push(`Object ${entry.key} content is missing`);
        failed = true;
      } else {
        try {
          const hashed = await hashStreamHex(object.body, entry.size);
          if (hashed.size !== entry.size || hashed.sha256 !== entry.sha256) {
            verificationErrors.push(`Object ${entry.key} checksum does not match the manifest`);
            failed = true;
          }
        } catch {
          verificationErrors.push(`Object ${entry.key} could not be read for verification`);
          failed = true;
        }
      }
    }
    if (failed) {
      failedKeys.push(entry.key);
      if (verificationErrors.length >= 50) break;
    }
  }
  if (verificationErrors.length > 0) {
    // Forget progress for failed objects so the next resume uploads them again.
    for (let offset = 0; offset < failedKeys.length; offset += 50) {
      const chunk = failedKeys.slice(offset, offset + 50);
      await db
        .prepare(
          "DELETE FROM import_objects WHERE session_id=? AND object_key IN (" +
            chunk.map(() => "?").join(",") +
            ")",
        )
        .bind(session.id, ...chunk)
        .run();
    }
    return c.json(
      {
        error: "Stored object verification failed; target metadata was not changed",
        code: "object_verification_failed",
        details: verificationErrors,
      },
      422,
    );
  }

  const summary = computeMetadataSummary(doc);
  const now = new Date().toISOString();
  const statements = [
    // Freeze triggers reject application mutations in SQLite/D1. Removing the
    // freeze as the first statement of this single transaction lets the metadata
    // replacement below run; if any statement or verification guard fails, the
    // rollback restores both the freeze and the previous target metadata.
    db
      .prepare("DELETE FROM migration_freeze WHERE id=1 AND kind='import' AND reference_id=?")
      .bind(session.id),
    ...applyMetadataStatements(db, doc),
    db.prepare("DELETE FROM import_objects WHERE session_id=?").bind(session.id),
    db.prepare("DELETE FROM import_metadata WHERE session_id=?").bind(session.id),
    db.prepare("DELETE FROM import_sessions WHERE id=?").bind(session.id),
  ];
  const started = Date.now();
  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error).includes("DAVORA_IMPORT_VERIFICATION_FAILED"))
      return c.json(
        {
          error: "Post-import verification failed; target metadata was rolled back",
          code: "verification_failed",
        },
        422,
      );
    return c.json(
      {
        error: "Import commit failed; target metadata was preserved",
        code: "commit_failed",
      },
      422,
    );
  }
  return c.json({
    committed: true,
    sessionId: session.id,
    metadataSha256: manifest.metadata.sha256,
    committedAt: now,
    durationMs: Date.now() - started,
    verification: {
      ...summary,
      objectCount: manifest.objects.length,
      objectBytes: summary.objectBytes,
    },
  });
});

migrationAdmin.delete("/import/sessions/:id", async (c) => {
  const runtime = getRuntime(c);
  const db = runtime.db;
  const session = await loadSession(db, c.req.param("id"));
  if (!session)
    return c.json({ error: "Import session not found", code: "session_not_found" }, 404);
  const manifest = parseStoredManifest(session);
  if (!manifest)
    return c.json({ error: "Stored manifest is invalid", code: "manifest_corrupt" }, 500);
  const { results } = await db
    .prepare("SELECT object_key FROM import_objects WHERE session_id=?")
    .bind(session.id)
    .all<{ object_key: string }>();
  const keys = results.map((row) => row.object_key);
  if (keys.length > 0) {
    try {
      for (let offset = 0; offset < keys.length; offset += 500) {
        await runtime.files.delete(keys.slice(offset, offset + 500));
      }
    } catch {
      return c.json(
        { error: "Could not remove uploaded objects; retry cancel", code: "cleanup_failed" },
        503,
      );
    }
  }
  await db.batch([
    db.prepare("DELETE FROM import_objects WHERE session_id=?").bind(session.id),
    db.prepare("DELETE FROM import_metadata WHERE session_id=?").bind(session.id),
    db.prepare("DELETE FROM import_sessions WHERE id=?").bind(session.id),
    db
      .prepare("DELETE FROM migration_freeze WHERE id=1 AND kind='import' AND reference_id=?")
      .bind(session.id),
  ]);
  return c.body(null, 204);
});

export { METADATA_FORMAT };
