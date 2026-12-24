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
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MAX_MEMBERS = 80;
export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export const parentPath = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
export const subtree = "(path = ? OR substr(path,1,length(?)+1) = ? || '/')";

export class Store {
  readonly db: D1Database;
  readonly user: string;
  constructor(db: D1Database, user: string) {
    this.db = db;
    this.user = user;
  }

  statement(sql: string, ...args: unknown[]) {
    return this.db.prepare(sql).bind(...args);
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
      "SELECT * FROM dav_resources WHERE user_id=? AND path=?",
      this.user,
      path,
    ).first<Resource>();
  }

  async children(resource: Resource) {
    const result = await this.statement(
      "SELECT * FROM dav_resources WHERE user_id=? AND parent_id=? ORDER BY path LIMIT ?",
      this.user,
      resource.id,
      501,
    ).all<Resource>();
    if (result.results.length > 500) throw new DavError(507, "Collection listing limit exceeded");
    return result.results;
  }

  async members(path: string) {
    const result = await this.statement(
      "SELECT * FROM dav_resources WHERE user_id=? AND " +
        subtree +
        " ORDER BY length(path),path LIMIT ?",
      this.user,
      path,
      path,
      path,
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
    const statements: D1PreparedStatement[] = [];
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
    statements: D1PreparedStatement[],
    operation = id(),
    uploadKey?: string,
  ) {
    try {
      await this.db.batch([
        // A CHECK constraint aborts the entire transaction on stale snapshots.
        this.statement(
          "UPDATE dav_spaces SET revision=CASE WHEN revision=? AND (? IS NULL OR EXISTS(SELECT 1 FROM dav_uploads WHERE object_key=? AND user_id=? AND retired_at IS NULL)) THEN revision+1 ELSE -1 END WHERE user_id=?",
          revision,
          uploadKey ?? null,
          uploadKey ?? null,
          this.user,
          this.user,
        ),
        ...statements,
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
    } catch {
      // The remote commit may have succeeded despite a lost response; never delete an uploaded
      // object on this ambiguous path. A receipt is inserted in the same transaction.
      try {
        const receipt = await this.statement(
          "SELECT id FROM dav_commits WHERE id=? AND user_id=?",
          operation,
          this.user,
        ).first();
        if (receipt) return;
        if ((await this.revision()) !== revision)
          throw new DavError(409, "Concurrent change; retry");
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
