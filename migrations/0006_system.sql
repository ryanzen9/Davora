-- davora-statement
ALTER TABLE users ADD COLUMN quota_bytes INTEGER CHECK (quota_bytes IS NULL OR quota_bytes>=0);
-- davora-statement
CREATE TABLE dav_usage (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes>=0),
  file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count>=0),
  quota_start_bytes INTEGER CHECK (quota_start_bytes IS NULL OR quota_start_bytes>=0)
);
-- davora-statement
INSERT INTO dav_usage(user_id,used_bytes,file_count)
SELECT u.id,COALESCE(SUM(r.size),0),COUNT(r.id) FROM users u LEFT JOIN dav_resources r ON r.user_id=u.id AND r.kind='file' GROUP BY u.id;
-- davora-statement
CREATE TRIGGER usage_new_user AFTER INSERT ON users BEGIN
  INSERT INTO dav_usage(user_id) VALUES(NEW.id);
END;
-- davora-statement
CREATE TRIGGER quota_file_insert BEFORE INSERT ON dav_resources WHEN NEW.kind='file' AND EXISTS (
  SELECT 1 FROM users u JOIN dav_usage z ON z.user_id=u.id WHERE u.id=NEW.user_id AND z.quota_start_bytes IS NULL AND u.quota_bytes IS NOT NULL AND NEW.size>0 AND z.used_bytes+NEW.size>u.quota_bytes
) BEGIN
  SELECT RAISE(ABORT,'DAVORA_QUOTA_EXCEEDED');
END;
-- davora-statement
CREATE TRIGGER quota_file_update BEFORE UPDATE OF size,kind ON dav_resources WHEN EXISTS (
  SELECT 1 FROM users u JOIN dav_usage z ON z.user_id=u.id WHERE u.id=NEW.user_id AND z.quota_start_bytes IS NULL AND u.quota_bytes IS NOT NULL
    AND (CASE NEW.kind WHEN 'file' THEN NEW.size ELSE 0 END)>(CASE OLD.kind WHEN 'file' THEN OLD.size ELSE 0 END)
    AND z.used_bytes+(CASE NEW.kind WHEN 'file' THEN NEW.size ELSE 0 END)-(CASE OLD.kind WHEN 'file' THEN OLD.size ELSE 0 END)>u.quota_bytes
) BEGIN
  SELECT RAISE(ABORT,'DAVORA_QUOTA_EXCEEDED');
END;
-- davora-statement
-- All Store mutations snapshot usage and validate their net effect in the same
-- D1 batch. COPY overwrite can remove larger destination files before inserting.
CREATE TRIGGER quota_operation_finish BEFORE UPDATE OF quota_start_bytes ON dav_usage
WHEN OLD.quota_start_bytes IS NOT NULL AND NEW.quota_start_bytes IS NULL AND NEW.used_bytes>OLD.quota_start_bytes AND EXISTS(SELECT 1 FROM users u WHERE u.id=NEW.user_id AND u.quota_bytes IS NOT NULL AND NEW.used_bytes>u.quota_bytes) BEGIN
  SELECT RAISE(ABORT,'DAVORA_QUOTA_EXCEEDED');
END;
-- davora-statement
CREATE TRIGGER prevent_resource_owner_change BEFORE UPDATE OF user_id ON dav_resources WHEN NEW.user_id<>OLD.user_id BEGIN
  SELECT RAISE(ABORT,'DAVORA_OWNER_CHANGE_UNSUPPORTED');
END;
-- davora-statement
CREATE TRIGGER usage_file_insert AFTER INSERT ON dav_resources WHEN NEW.kind='file' BEGIN
  UPDATE dav_usage SET used_bytes=used_bytes+NEW.size,file_count=file_count+1 WHERE user_id=NEW.user_id;
END;
-- davora-statement
CREATE TRIGGER usage_file_update AFTER UPDATE OF size,kind ON dav_resources BEGIN
  UPDATE dav_usage SET used_bytes=used_bytes+(CASE NEW.kind WHEN 'file' THEN NEW.size ELSE 0 END)-(CASE OLD.kind WHEN 'file' THEN OLD.size ELSE 0 END),file_count=file_count+(NEW.kind='file')-(OLD.kind='file') WHERE user_id=NEW.user_id;
END;
-- davora-statement
CREATE TRIGGER usage_file_delete AFTER DELETE ON dav_resources WHEN OLD.kind='file' BEGIN
  UPDATE dav_usage SET used_bytes=used_bytes-OLD.size,file_count=file_count-1 WHERE user_id=OLD.user_id;
END;
-- davora-statement
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  actor_id TEXT,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  subject_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- davora-statement
CREATE INDEX audit_events_created ON audit_events(created_at);
-- davora-statement
CREATE TRIGGER audit_setup AFTER INSERT ON instance_setup BEGIN
  INSERT INTO audit_events(kind,actor_id,subject_type,subject_id,subject_user_id) VALUES('instance.initialized',NEW.initial_admin_id,'user',NEW.initial_admin_id,NEW.initial_admin_id);
END;
-- davora-statement
CREATE TRIGGER audit_user_created AFTER INSERT ON users BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('user.created','user',NEW.id,NEW.id);
END;
-- davora-statement
CREATE TRIGGER audit_user_status AFTER UPDATE OF disabled_at ON users WHEN (OLD.disabled_at IS NULL)<>(NEW.disabled_at IS NULL) BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES(CASE WHEN NEW.disabled_at IS NULL THEN 'user.enabled' ELSE 'user.disabled' END,'user',NEW.id,NEW.id);
END;
-- davora-statement
CREATE TRIGGER audit_user_password AFTER UPDATE OF password_hash ON users WHEN NEW.password_hash IS NOT OLD.password_hash BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('user.password_changed','user',NEW.id,NEW.id);
END;
-- davora-statement
CREATE TRIGGER audit_user_quota AFTER UPDATE OF quota_bytes ON users WHEN NEW.quota_bytes IS NOT OLD.quota_bytes BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('user.quota_changed','user',NEW.id,NEW.id);
END;
-- davora-statement
CREATE TRIGGER audit_credential_create AFTER INSERT ON credentials BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('credential.created','credential',NEW.id,NEW.user_id);
END;
-- davora-statement
CREATE TRIGGER audit_credential_revoke AFTER UPDATE OF revoked_at ON credentials WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('credential.revoked','credential',NEW.id,NEW.user_id);
END;
-- davora-statement
CREATE TRIGGER audit_grant_create AFTER INSERT ON directory_grants BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('grant.created','grant',NEW.id,NEW.user_id);
END;
-- davora-statement
CREATE TRIGGER audit_grant_update AFTER UPDATE OF permission ON directory_grants WHEN OLD.permission<>NEW.permission BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('grant.updated','grant',NEW.id,NEW.user_id);
END;
-- davora-statement
CREATE TRIGGER audit_grant_revoke AFTER UPDATE OF revoked_at ON directory_grants WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('grant.revoked','grant',NEW.id,NEW.user_id);
END;
