import type { AccessGuard } from "../auth/resource-access.ts";
import type { DatabaseStatement, MetadataDatabase } from "../storage/types.ts";
export type Resource = {
  id: string;
  user_id: string;
  parent_id: string | null;
  path: string;
  kind: "file" | "directory";
  object_key: string | null;
  size: number;
  content_type: string | null;
  created_at: string;
  modified_at: string;
  version: string;
  properties: string;
};

export class DavError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class ConcurrentChangeError extends DavError {
  constructor() {
    super(409, "Concurrent change; refresh and retry");
  }
}

export const MAX_MEMBERS = 80;
export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export const parentPath = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
export const subtree = "(path = ? OR substr(path,1,length(?)+1) = ? || '/')";

export class Store {
  readonly db: MetadataDatabase;
  readonly user: string;
  readonly guard?: AccessGuard;
  constructor(db: MetadataDatabase, user: string, guard?: AccessGuard) {
    this.db = db;
    this.user = user;
    this.guard = guard;
  }

  statement(sql: string, ...args: unknown[]) {
    return this.db.prepare(sql).bind(...args);
  }

  get guardSql() {
    return this.guard ? " AND (" + this.guard.sql + ")" : "";
  }
  get guardValues() {
    return this.guard?.values ?? [];
  }
  async checkAccess() {
    if (
      this.guard &&
      !(await this.statement(
        "SELECT 1 AS allowed WHERE " + this.guard.sql,
        ...this.guard.values,
      ).first())
    )
      throw new DavError(403, "Access changed");
  }
  async initialize() {
    if (await this.statement("SELECT user_id FROM dav_spaces WHERE user_id=?", this.user).first())
      return;
    await this.db.batch([
      this.statement("INSERT OR IGNORE INTO dav_spaces(user_id) VALUES (?)", this.user),
      this.statement(
        "INSERT OR IGNORE INTO dav_resources(id,user_id,path,kind,created_at,modified_at,version) VALUES (?,?,'/','directory',?,?,?)",
        id(),
        this.user,
        now(),
        now(),
        id(),
      ),
    ]);
  }

  async revision() {
    const row = await this.statement(
      "SELECT revision FROM dav_spaces WHERE user_id=?",
      this.user,
    ).first<{ revision: number }>();
    if (!row) throw new DavError(503, "Resource space unavailable");
    return row.revision;
  }

  get(path: string) {
    return this.statement(
      "SELECT * FROM dav_resources WHERE user_id=? AND path=?" + this.guardSql,
      this.user,
      path,
      ...this.guardValues,
    ).first<Resource>();
  }

  async listing(path: string, depth: "0" | "1") {
    // Read the target and direct children within the same SQL snapshot.
    // If the target is moved concurrently, a stale parent ID must never cause
    // paths outside the requested (possibly scoped) subtree to be returned.
    const { results } = await this.statement(
      "SELECT * FROM dav_resources WHERE user_id=? AND (path=? OR (?='1' AND parent_id=(SELECT id FROM dav_resources WHERE user_id=? AND path=?)))" +
        this.guardSql +
        " ORDER BY path LIMIT 502",
      this.user,
      path,
      depth,
      this.user,
      path,
      ...this.guardValues,
    ).all<Resource>();
    if (results.length > 501) throw new DavError(507, "Collection listing limit exceeded");
    if (!results.length || results[0].path !== path) throw new DavError(404, "Resource not found");
    return results;
  }

  async members(path: string) {
    const result = await this.statement(
      "SELECT * FROM dav_resources WHERE user_id=? AND " +
        subtree +
        this.guardSql +
        " ORDER BY length(path),path LIMIT ?",
      this.user,
      path,
      path,
      path,
      ...this.guardValues,
      MAX_MEMBERS + 1,
    ).all<Resource>();
    if (result.results.length > MAX_MEMBERS)
      throw new DavError(507, "Recursive operation limit exceeded");
    return result.results;
  }

  async parent(path: string) {
    const parent = await this.get(parentPath(path));
    if (parent?.kind !== "directory") throw new DavError(409, "Parent collection does not exist");
    return parent;
  }

  insert(resource: Resource) {
    return this.insertMany([resource])[0];
  }
  insertMany(resources: Resource[]) {
    const statements: DatabaseStatement[] = [];
    // D1 limits each statement to 100 parameters; eight 12-column rows fit.
    for (let offset = 0; offset < resources.length; offset += 8) {
      const chunk = resources.slice(offset, offset + 8);
      statements.push(
        this.statement(
          "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,content_type,created_at,modified_at,version,properties) VALUES " +
            chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?)").join(","),
          ...chunk.flatMap((r) => [
            r.id,
            r.user_id,
            r.parent_id,
            r.path,
            r.kind,
            r.object_key,
            r.size,
            r.content_type,
            r.created_at,
            r.modified_at,
            r.version,
            r.properties,
          ]),
        ),
      );
    }
    return statements;
  }

  remove(path: string) {
    return this.statement("DELETE FROM dav_resources WHERE user_id=? AND path=?", this.user, path);
  }

  touch(resource: Resource | null) {
    return this.statement(
      "UPDATE dav_resources SET modified_at=?, version=? WHERE user_id=? AND id=?",
      now(),
      id(),
      this.user,
      resource?.id ?? "",
    );
  }

  async commit(
    revision: number,
    statements: DatabaseStatement[],
    operation = id(),
    uploadKey?: string,
  ) {
    try {
      await this.db.batch([
        // A CHECK constraint aborts the entire transaction on stale snapshots.
        this.statement(
          "UPDATE dav_spaces SET revision=CASE WHEN revision=? AND (? IS NULL OR EXISTS(SELECT 1 FROM dav_uploads WHERE object_key=? AND user_id=? AND retired_at IS NULL))" +
            this.guardSql +
            " THEN revision+1 ELSE -1 END WHERE user_id=?",
          revision,
          uploadKey ?? null,
          uploadKey ?? null,
          this.user,
          ...this.guardValues,
          this.user,
        ),
        this.statement(
          "UPDATE dav_usage SET quota_start_bytes=used_bytes WHERE user_id=?",
          this.user,
        ),
        ...statements,
        // Enforce the net logical increase after all resource mutations.
        this.statement("UPDATE dav_usage SET quota_start_bytes=NULL WHERE user_id=?", this.user),
        ...(uploadKey
          ? [
              this.statement(
                "UPDATE dav_uploads SET unreferenced_at=NULL WHERE object_key=? AND user_id=?",
                uploadKey,
                this.user,
              ),
            ]
          : []),
        this.statement(
          "INSERT INTO dav_commits(id,user_id,created_at) VALUES (?,?,?)",
          operation,
          this.user,
          now(),
        ),
      ]);
    } catch (commitError) {
      // The remote commit may have succeeded despite a lost response; never delete an uploaded
      // object on this ambiguous path. A receipt is inserted in the same transaction.
      try {
        const outcome = await this.statement(
          "SELECT revision, EXISTS(SELECT 1 FROM dav_commits WHERE id=? AND user_id=?) AS committed FROM dav_spaces WHERE user_id=?",
          operation,
          this.user,
          this.user,
        ).first<{ revision: number; committed: number }>();
        if (outcome?.committed) return;
        await this.checkAccess();
        // Check receipt and revision in a single read. Reading them separately
        // could misclassify a commit finishing between the two queries as a conflict.
        if (outcome && outcome.revision !== revision) throw new ConcurrentChangeError();
        if (outcome && String(commitError).includes("DAVORA_QUOTA_EXCEEDED"))
          throw new DavError(507, "Storage quota exceeded");
        if (String(commitError).includes("DAVORA_MIGRATION_FROZEN"))
          throw new DavError(423, "Writes paused for migration", "migration_frozen");
      } catch (error) {
        if (error instanceof DavError) throw error;
      }
      throw new DavError(503, "Commit outcome unavailable; refresh before retrying");
    }
  }

  async stage(key: string) {
    await this.statement(
      "INSERT INTO dav_uploads(object_key,user_id,created_at) VALUES (?,?,?)",
      key,
      this.user,
      now(),
    ).run();
  }

  // Maximum allowed resulting size for a PUT of oldSize bytes in this space.
  // Null means unlimited; when already over quota only equal/shrinking replaces fit.
  async uploadAllowance(oldSize: number): Promise<number | null> {
    const row = await this.statement(
      "SELECT u.quota_bytes AS quota,z.used_bytes AS used FROM users u JOIN dav_usage z ON z.user_id=u.id WHERE u.id=?",
      this.user,
    ).first<{ quota: number | null; used: number }>();
    if (!row) throw new DavError(503, "Storage quota unavailable");
    if (row.quota === null) return null;
    return Math.max(oldSize, row.quota - row.used + oldSize);
  }

  async requeueRetiredUpload(key: string) {
    // A slow upload can finish after a collector already deleted its retired key.
    // The publication guard makes that key unreachable; arrange another idempotent
    // cleanup, but never touch a referenced or not-yet-retired object.
    await this.statement(
      "UPDATE dav_uploads SET unreferenced_at=retired_at,cleanup_generation=cleanup_generation+1 WHERE user_id=? AND object_key=? AND retired_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM dav_resources WHERE object_key=?)",
      this.user,
      key,
      key,
    ).run();
  }

  resource(path: string, parent: Resource, kind: Resource["kind"]): Resource {
    const date = now();
    return {
      id: id(),
      user_id: this.user,
      parent_id: parent.id,
      path,
      kind,
      object_key: null,
      size: 0,
      content_type: null,
      created_at: date,
      modified_at: date,
      version: id(),
      properties: "[]",
    };
  }
}
