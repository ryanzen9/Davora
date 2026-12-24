CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disabled_at TEXT
);

CREATE TABLE credentials (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  label TEXT NOT NULL,
  secret_hash TEXT UNIQUE NOT NULL,
  scope_path TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write', 'manage')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT
);

CREATE INDEX credentials_user_idx ON credentials(user_id);
