-- Migration freeze, versioned import sessions and atomic post-import guards.
CREATE TABLE IF NOT EXISTS migration_freeze (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('export', 'import')),
  reference_id TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS import_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  manifest TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  metadata_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'finalizing')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_objects (
  session_id TEXT NOT NULL REFERENCES import_sessions(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  PRIMARY KEY (session_id, object_key)
);

CREATE TABLE IF NOT EXISTS import_metadata (
  session_id TEXT NOT NULL REFERENCES import_sessions(id) ON DELETE CASCADE,
  chunk INTEGER NOT NULL CHECK (chunk >= 0),
  data TEXT NOT NULL,
  PRIMARY KEY (session_id, chunk)
);

-- The metadata replacement batch inserts expected totals here. Any mismatch
-- aborts the whole batch, keeping the previous target metadata and freeze intact.
CREATE TABLE IF NOT EXISTS import_verifications (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  users INTEGER NOT NULL,
  resources INTEGER NOT NULL,
  files INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  changes INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS import_verify_guard BEFORE INSERT ON import_verifications
WHEN (SELECT COUNT(*) FROM users) <> NEW.users
  OR (SELECT COUNT(*) FROM dav_resources) <> NEW.resources
  OR (SELECT COUNT(*) FROM dav_resources WHERE kind = 'file') <> NEW.files
  OR (SELECT COALESCE(SUM(size), 0) FROM dav_resources WHERE kind = 'file') <> NEW.total_bytes
  OR (SELECT COUNT(*) FROM dav_changes) <> NEW.changes
  OR (SELECT COUNT(*) FROM instance_setup) <> 1
  OR EXISTS (
    SELECT 1 FROM dav_resources r
    WHERE r.kind = 'file' AND (r.object_key IS NULL OR r.parent_id IS NULL)
  )
  OR EXISTS (
    SELECT 1 FROM users u
    LEFT JOIN dav_usage z ON z.user_id = u.id
    LEFT JOIN (
      SELECT user_id, SUM(size) AS used, COUNT(*) AS files
      FROM dav_resources WHERE kind = 'file' GROUP BY user_id
    ) s ON s.user_id = u.id
    WHERE z.user_id IS NULL
      OR z.used_bytes <> COALESCE(s.used, 0)
      OR z.file_count <> COALESCE(s.files, 0)
  )
  OR EXISTS (
    SELECT 1 FROM users u
    LEFT JOIN dav_spaces p ON p.user_id = u.id
    LEFT JOIN dav_resources r ON r.user_id = u.id AND r.path = '/' AND r.kind = 'directory'
    WHERE p.user_id IS NULL OR r.id IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_IMPORT_VERIFICATION_FAILED');
END;

-- Application tables are fenced in SQLite/D1 while a migration freeze exists,
-- so requests that passed HTTP middleware before the freeze cannot commit later.
-- Import finalization deletes the freeze row as the first statement of its single
-- transaction; a failed transaction rolls that deletion back with the freeze intact.
CREATE TRIGGER IF NOT EXISTS migration_freeze_users_insert BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_users_update BEFORE UPDATE ON users
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_users_delete BEFORE DELETE ON users
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_credentials_insert BEFORE INSERT ON credentials
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_credentials_update BEFORE UPDATE ON credentials
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_credentials_delete BEFORE DELETE ON credentials
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_directory_grants_insert BEFORE INSERT ON directory_grants
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_directory_grants_update BEFORE UPDATE ON directory_grants
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_directory_grants_delete BEFORE DELETE ON directory_grants
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_spaces_insert BEFORE INSERT ON dav_spaces
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_spaces_update BEFORE UPDATE ON dav_spaces
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_spaces_delete BEFORE DELETE ON dav_spaces
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_usage_insert BEFORE INSERT ON dav_usage
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_usage_update BEFORE UPDATE ON dav_usage
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_usage_delete BEFORE DELETE ON dav_usage
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_resources_insert BEFORE INSERT ON dav_resources
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_resources_update BEFORE UPDATE ON dav_resources
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_resources_delete BEFORE DELETE ON dav_resources
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_uploads_insert BEFORE INSERT ON dav_uploads
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_uploads_update BEFORE UPDATE ON dav_uploads
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_uploads_delete BEFORE DELETE ON dav_uploads
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_locks_insert BEFORE INSERT ON dav_locks
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_locks_update BEFORE UPDATE ON dav_locks
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_locks_delete BEFORE DELETE ON dav_locks
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_commits_insert BEFORE INSERT ON dav_commits
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_commits_update BEFORE UPDATE ON dav_commits
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_dav_commits_delete BEFORE DELETE ON dav_commits
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_public_shares_insert BEFORE INSERT ON public_shares
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_public_shares_update BEFORE UPDATE ON public_shares
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_public_shares_delete BEFORE DELETE ON public_shares
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_instance_setup_insert BEFORE INSERT ON instance_setup
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_instance_setup_update BEFORE UPDATE ON instance_setup
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;

CREATE TRIGGER IF NOT EXISTS migration_freeze_instance_setup_delete BEFORE DELETE ON instance_setup
WHEN EXISTS (SELECT 1 FROM migration_freeze WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'DAVORA_MIGRATION_FROZEN');
END;
