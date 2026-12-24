-- davora-statement
CREATE TABLE directory_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  resource_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK(permission IN ('read','write')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT
);
-- davora-statement
CREATE UNIQUE INDEX active_grant_unique ON directory_grants(user_id,resource_id) WHERE revoked_at IS NULL;
-- davora-statement
CREATE INDEX grants_user_idx ON directory_grants(user_id,revoked_at);
-- davora-statement
ALTER TABLE credentials ADD COLUMN scope_resource_id TEXT;
-- davora-statement
ALTER TABLE credentials ADD COLUMN grant_id TEXT;
-- davora-statement
-- IDs deliberately remain after target deletion so an old grant/credential cannot
-- silently attach to a different resource recreated at the same path.
CREATE VIEW dav_credential_access AS
SELECT c.id,c.user_id AS account_id,u.username,c.label,c.secret_hash,
  COALESCE(r.user_id,c.user_id) AS user_id, COALESCE(r.path,c.scope_path) AS scope,
  CASE WHEN c.permission='write' AND g.permission='read' THEN 'read' ELSE c.permission END AS permission,
  c.scope_resource_id,c.grant_id
FROM credentials c
JOIN users u ON u.id=c.user_id
LEFT JOIN dav_resources r ON r.id=c.scope_resource_id
LEFT JOIN directory_grants g ON g.id=c.grant_id
LEFT JOIN dav_resources gr ON gr.id=g.resource_id
WHERE c.revoked_at IS NULL AND u.disabled_at IS NULL AND (
  (c.scope_resource_id IS NULL AND c.grant_id IS NULL)
  OR (r.kind='directory' AND (
    (c.grant_id IS NULL AND r.user_id=c.user_id)
    OR (g.user_id=c.user_id AND g.revoked_at IS NULL AND gr.kind='directory' AND r.user_id=gr.user_id
      AND (gr.path='/' OR r.path=gr.path OR substr(r.path,1,length(gr.path)+1)=gr.path||'/'))
  ))
);
