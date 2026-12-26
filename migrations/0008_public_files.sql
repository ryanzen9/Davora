-- Explicitly published files are readable without an account until unpublished
-- or deleted. The public share ID is separate from the internal resource ID.
-- davora-statement
CREATE TABLE public_shares (
  id TEXT PRIMARY KEY NOT NULL,
  resource_id TEXT NOT NULL UNIQUE REFERENCES dav_resources(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- davora-statement
CREATE INDEX public_shares_created_idx ON public_shares(created_at DESC, id DESC);
-- davora-statement
CREATE TRIGGER audit_public_share_create AFTER INSERT ON public_shares
BEGIN
  INSERT INTO audit_events(kind,actor_id,subject_type,subject_id)
  VALUES('public_file.published',NEW.created_by,'resource',NEW.resource_id);
END;
-- davora-statement
CREATE TRIGGER audit_public_share_delete AFTER DELETE ON public_shares
BEGIN
  INSERT INTO audit_events(kind,subject_type,subject_id)
  VALUES('public_file.unpublished','resource',OLD.resource_id);
END;
