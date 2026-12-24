-- davora-statement
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user'));
-- davora-statement
ALTER TABLE users ADD COLUMN password_hash TEXT;
-- davora-statement
ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
-- davora-statement
CREATE TABLE instance_setup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  initialized_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  initial_admin_id TEXT NOT NULL REFERENCES users(id)
);
-- davora-statement
CREATE TABLE web_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  auth_version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- davora-statement
CREATE INDEX web_sessions_expiry ON web_sessions(expires_at);
-- davora-statement
CREATE INDEX web_sessions_user ON web_sessions(user_id);
-- davora-statement
CREATE TABLE auth_attempts (
  bucket TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
-- davora-statement
CREATE INDEX auth_attempts_window ON auth_attempts(window);
-- davora-statement
INSERT OR IGNORE INTO dav_spaces(user_id) SELECT id FROM users;
-- davora-statement
INSERT OR IGNORE INTO dav_resources(id,user_id,path,kind,created_at,modified_at,version)
SELECT lower(hex(randomblob(16))),id,'/','directory',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),lower(hex(randomblob(16))) FROM users;
-- davora-statement
CREATE TRIGGER initialize_user_space AFTER INSERT ON users BEGIN
  INSERT INTO dav_spaces(user_id) VALUES (NEW.id);
  INSERT INTO dav_resources(id,user_id,path,kind,created_at,modified_at,version)
  VALUES (lower(hex(randomblob(16))),NEW.id,'/','directory',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),lower(hex(randomblob(16))));
END;
-- davora-statement
CREATE TRIGGER invalidate_sessions_on_status_change AFTER UPDATE OF disabled_at ON users
WHEN OLD.disabled_at IS NOT NEW.disabled_at BEGIN
  UPDATE users SET auth_version=auth_version+1 WHERE id=NEW.id;
  DELETE FROM web_sessions WHERE user_id=NEW.id;
END;
