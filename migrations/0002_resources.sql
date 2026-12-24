CREATE TABLE dav_spaces (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

CREATE TABLE dav_resources (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT REFERENCES dav_resources(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  object_key TEXT,
  size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  content_type TEXT,
  created_at TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  version TEXT NOT NULL,
  properties TEXT NOT NULL DEFAULT '[]',
  UNIQUE (user_id, path),
  CHECK ((kind = 'file' AND object_key IS NOT NULL) OR (kind = 'directory' AND object_key IS NULL))
);
CREATE INDEX dav_resources_parent_idx ON dav_resources(user_id, parent_id);
CREATE INDEX dav_resources_object_idx ON dav_resources(object_key);

CREATE TABLE dav_uploads (
  object_key TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  unreferenced_at TEXT,
  retired_at TEXT
);
CREATE INDEX dav_uploads_gc_idx ON dav_uploads(unreferenced_at, retired_at);

CREATE TABLE dav_commits (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE dav_locks (
  token TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  credential_id TEXT NOT NULL REFERENCES credentials(id),
  path TEXT NOT NULL,
  depth TEXT NOT NULL CHECK (depth IN ('0', 'infinity')),
  expires_at INTEGER NOT NULL
);
CREATE INDEX dav_locks_user_idx ON dav_locks(user_id, expires_at);
