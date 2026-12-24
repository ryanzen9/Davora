-- davora-statement
ALTER TABLE dav_uploads ADD COLUMN cleanup_generation INTEGER NOT NULL DEFAULT 0;
-- davora-statement
CREATE TABLE dav_changes (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  cursor TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  user_id TEXT NOT NULL REFERENCES users(id),
  resource_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  action TEXT NOT NULL CHECK (action IN ('create','update','delete','move-from','move-to')),
  version TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- davora-statement
CREATE INDEX dav_changes_user_sequence_idx ON dav_changes(user_id, sequence);
-- davora-statement
CREATE INDEX dav_changes_user_path_sequence_idx ON dav_changes(user_id, path, sequence);
-- davora-statement
-- Existing spaces receive a baseline of their current resources, not invented past events.
INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
SELECT user_id,id,path,kind,'create',version,modified_at FROM dav_resources ORDER BY user_id,path;
-- davora-statement
CREATE TRIGGER dav_changes_insert AFTER INSERT ON dav_resources
BEGIN
  INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
  VALUES (NEW.user_id,NEW.id,NEW.path,NEW.kind,'create',NEW.version,NEW.modified_at);
END;
-- davora-statement
CREATE TRIGGER dav_changes_delete AFTER DELETE ON dav_resources
BEGIN
  INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
  VALUES (OLD.user_id,OLD.id,OLD.path,OLD.kind,'delete',OLD.version,OLD.modified_at);
END;
-- davora-statement
CREATE TRIGGER dav_changes_move AFTER UPDATE OF path ON dav_resources
WHEN OLD.path <> NEW.path
BEGIN
  INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
  VALUES (OLD.user_id,OLD.id,OLD.path,OLD.kind,'move-from',OLD.version,OLD.modified_at);
  INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
  VALUES (NEW.user_id,NEW.id,NEW.path,NEW.kind,'move-to',NEW.version,NEW.modified_at);
END;
-- davora-statement
CREATE TRIGGER dav_changes_update AFTER UPDATE ON dav_resources
WHEN OLD.path = NEW.path AND (
  OLD.version <> NEW.version OR OLD.modified_at <> NEW.modified_at OR
  OLD.properties <> NEW.properties OR OLD.object_key IS NOT NEW.object_key OR
  OLD.content_type IS NOT NEW.content_type OR OLD.size <> NEW.size
)
BEGIN
  INSERT INTO dav_changes(user_id,resource_id,path,kind,action,version,modified_at)
  VALUES (NEW.user_id,NEW.id,NEW.path,NEW.kind,'update',NEW.version,NEW.modified_at);
END;
