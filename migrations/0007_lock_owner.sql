-- Preserve bounded, validated DAV owner XML for new locks. Existing locks retain their token and expiry.
ALTER TABLE dav_locks ADD COLUMN owner_xml TEXT;
