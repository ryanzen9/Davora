# Migration, backup and recovery

[简体中文](migration.md) · [Deployment](deployment.en.md) · [Compose self-hosting](compose.md) · [Validation records](validation.en.md)

One versioned export/import tool covers Cloudflare Workers to self-hosted migration, Standalone ↔ workerd (Beta) migration, portable pre-upgrade backups, and restore/rollback after verification or cutover failures. Raw D1/SQLite and R2/data-volume snapshots remain the recommended same-runtime whole-volume restore path; see the [Compose guide](compose.md) and [workerd guide](workerd.md).

## Supported directions and prerequisites

| Source → target                  | Method                                       | Status                                                                                                                                               |
| -------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standalone → Standalone          | Archive export/import                        | Verified (HTTPS, restart recovery and checksum failure cases)                                                                                        |
| Standalone ↔ workerd             | Archive export/import                        | Verified with both Docker Compose modes                                                                                                              |
| Cloudflare Workers → self-hosted | Export from Worker over HTTPS + local import | Cross-checked with the same CLI against the local Workers runtime (D1/R2 bindings); run the commands below against a real deployment after deploying |
| Backup → fresh instance          | Archive import                               | Verified (rollback/restore drill)                                                                                                                    |
| Any mode → non-empty target      | —                                            | Rejected (`409 target_not_empty`) to avoid overwriting existing data                                                                                 |

The tool is `scripts/migrate.ts` and only needs Node.js 24 plus HTTPS access; it does not require Bun, wrangler, or direct access to host database files. Run it from a repository checkout matching the target version:

```sh
export DAVORA_MIGRATE_PASSWORD='admin-password'
node scripts/migrate.ts --help
```

`--password` is also accepted but lands in shell history; prefer the environment variable and unset it afterwards. `--insecure` is only for loopback acceptance tests with self-signed certificates; never use it for public endpoints.

## What is migrated

The archive is an uncompressed POSIX tar (roughly the size of the source data; it contains sensitive hashes, so use `umask 077` and encrypted storage). It contains `manifest.json`, `metadata.json`, and `objects/<storage-key>`. The manifest carries format version, object size, SHA-256 for every object and for metadata, statistical summaries, and an archive ID; metadata has its own version and schema version.

| Migrated                            | Details                                                                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Users, roles, disabled state, quota | IDs, usernames, password hashes, `auth_version` and quota are preserved; existing web passwords keep working                                                                                   |
| Device credentials                  | ID, hash, scope path/resource ID, grant binding, permission and revocation state are preserved; existing device passwords keep working and read-only/downgraded/revoked policy stays identical |
| Directories, resources and grants   | Stable resource IDs, parents, paths, versions/ETags, dead properties, object references and grants are preserved                                                                               |
| Object bytes                        | Object keys, sizes, content types and bytes are preserved; every object SHA-256 is verified                                                                                                    |
| Public shares                       | Public share IDs and content mapping are preserved                                                                                                                                             |
| WebDAV locks                        | Locks (token, depth, expiry and owner XML) are migrated; writes are frozen during migration so concurrent lock changes cannot race                                                             |
| Change history and audit            | `dav_changes` (cursors and sequence numbers), `audit_events`, upload tracking and setup state are preserved so existing sync cursors and audit ordering remain valid                           |
| Not migrated                        | Web sessions (all invalidated; sign in again), login rate-limit windows, commit receipts `dav_commits`, unreferenced/retired staging uploads, scheduler state, runtime TLS and configuration   |

Keep the target restricted while validating. Update clients' HTTPS addresses (Finder/WebDAV mounts, reverse-proxy hostname and certificate) after cutover; the server stores no fixed hostname. Credential and share IDs stay stable, while public URLs use the new origin.

## Freeze and export

Export first creates an export freeze through the admin session (`POST /api/v1/admin/migration/freeze`). While frozen, every application mutation (REST, DAV write methods, admin APIs) returns `423 migration_frozen`, and maintenance skips object/auth cleanup; read requests and migration admin endpoints remain reachable. SQLite/D1 triggers enforce the freeze on application tables as well, so requests already streaming or waiting to commit after passing the HTTP middleware cannot land after the snapshot; when creating an import session, target fresh-scaffold preflight, freeze acquisition and session creation happen in one write transaction. Metadata is read in one database transaction, then every referenced object is downloaded and checksummed.

```sh
umask 077
node scripts/migrate.ts export \
  --url https://source.example.org \
  --user admin \
  --output backup/source.davora.tar \
  --source-label standalone

node scripts/migrate.ts verify --input backup/source.davora.tar
```

- The CLI tries to clear the freeze after both success and failure. If the process is killed, the freeze remains in the database; inspect it with `node scripts/migrate.ts status ...` and clear it with `unfreeze ...`.
- `verify` locally checks tar integrity, manifest version, metadata preflight, object sizes and all SHA-256 checksums; it exits non-zero on failure. Export failures never leave a half-written archive (temporary file plus atomic rename).
- Export never modifies or deletes source data; once the freeze is released the source can keep serving. Run the export in a low-write window to keep the freeze short.

## Target preflight, import and cutover

1. Start or deploy a **fresh** instance (Standalone, workerd, or a new Workers instance) behind restricted access and initialize its administrator. Only the fresh scaffold (one administrator and a root directory) is accepted; files, extra directories, credentials, grants or shares make the target non-empty.
2. Run the import. The CLI first verifies the archive locally, then signs in to the target. When no import session is active it backs up the target (`--backup`, or a timestamped `.target-backup-*.davora.tar` by default), creates an import session, and freezes target writes.

```sh
node scripts/migrate.ts import \
  --url https://127.0.0.1:8787 \
  --user admin \
  --input backup/source.davora.tar \
  --backup backup/target-before-import.davora.tar \
  --insecure
```

The import session runs in this order; no failure replaces target metadata:

1. The server validates manifest format/version and the fresh target scaffold, creates the import session, and freezes writes.
2. Metadata JSON is uploaded and preflighted (byte length, SHA-256, table shapes and references: users/admins, path tree, parents, object references, grants, credential view policy, locks, shares, change history and audit).
3. Objects are uploaded one by one (each request verifies length, size and SHA-256; mismatches return `400/422` without recording progress); transient network errors or `5xx` responses retry up to 4 times.
4. Finalize re-reads every stored object to confirm size and SHA-256, then replaces all migratable metadata in one database transaction.
5. A verification trigger in the same transaction checks user/resource/file/total-byte/change-history counts, setup state, per-user root/usage consistency and non-null object references; any mismatch `RAISE(ABORT)` rolls back the whole transaction.
6. On success the freeze and import session are cleared atomically, writes resume, and the CLI compares the returned verification summary with the manifest before reporting success.

### Interruption, retry and checksum failures

| Situation                                                        | Behavior                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload interruption, target restart or transient storage failure | The import session, freeze and completed-object progress persist; target metadata is unchanged and writes still return 423. Re-running the **same import command** recognizes the matching archive digest, skips completed objects, and resumes the rest without overwriting the target |
| Metadata/object upload verification failure                      | Returns `422 metadata_invalid` / `checksum_mismatch`; progress is not recorded; target metadata is unchanged                                                                                                                                                                            |
| Finalize finds corrupted stored object                           | Returns `422 object_verification_failed` without committing metadata; failed objects are removed from progress so re-running the same command re-uploads them before committing                                                                                                         |
| Another active import session with a different archive           | Returns `409 import_in_progress`; cancel the old session with `cancel --session <id>` or use its matching archive to resume                                                                                                                                                             |
| Abandoning an import                                             | `node scripts/migrate.ts cancel --url ... --user admin --session <id>` removes uploaded objects, clears the session and freeze, leaving the original fresh scaffold                                                                                                                     |
| Target already has user data                                     | Returns `409 target_not_empty` before creating a session; nothing changes                                                                                                                                                                                                               |

```sh
# Inspect freeze/import session status
node scripts/migrate.ts status --url https://target.example.org --user admin

# Cancel an interrupted import and resume target writes
node scripts/migrate.ts cancel --url https://target.example.org --user admin --session <session-id>
```

### Cutover and rollback

- The source stays intact and usable after export **until you confirm cutover**. Before switching traffic, validate the target while it is restricted (login as admin and a normal user, old device credentials, granted directories, downloads/checksums, public shares and sync cursors), then switch DNS/reverse-proxy traffic.
- If validation fails before cutover, keep using the source; discard or cancel the target import. To roll back an already imported target, import the pre-import `--backup` archive into another fresh instance, verify it, and switch back.
- Import clears the target's web sessions; the old target administrator password no longer works. Sign in with source user passwords (password hashes are migrated); a temporary target admin account does not exist after import.
- Revoke device credentials that are no longer needed and unpublish public shares that should no longer be exposed.

## Cloudflare Workers to self-hosted

1. Confirm Worker access restrictions first per the [deployment guide](deployment.en.md) so the frozen window is not publicly exposed. If Cloudflare Access protects the whole hostname, configure a Service Auth policy limited to administrators/CI and send service credentials through `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`; repeat `--header 'Name: Value'` for other protected endpoints (avoid secrets in shell history).
2. Run the same `export` against the deployed Worker (a web administrator account; `--url` is the Worker HTTPS origin):

```sh
node scripts/migrate.ts export \
  --url https://files.example.org \
  --user admin \
  --output backup/cloud-davora.tar \
  --source-label cloudflare
```

3. Export reads D1 metadata and R2 object bytes; it does not delete or stop cloud resources. Import into the self-hosted target (Standalone recommended), verify, and only then clean up the old Worker/D1/R2 and access policies. The cloud source remains writable after unfreeze; stop cloud writes before cutover or re-export if files changed in between.
4. Known limitation: Cloudflare Workers request body limits follow the plan (commonly 100 MB), so uploading a single large object into a new Cloudflare Workers target may be rejected by the platform; migrating from cloud to a self-hosted target (import runs on local Standalone/workerd) is not subject to that limit. See [validation records and known limitations](validation.en.md).

## Operations and maintenance endpoint

- Daily 03:00 UTC cleanup shares its implementation with the maintenance endpoint and is skipped while frozen (`collected: 0`).
- Administrators can trigger cleanup or restore drills with `POST /api/v1/admin/system/maintenance`, optionally with `{"asOf":"ISO timestamp"}` to control the cutoff; it records a `system.maintenance_run` audit event and returns `423` while frozen. A future `asOf` expires sessions/rate-limit rows and advances object collection relative to that time; use carefully in production and keep the default current time for routine cleanup.
- Full acceptance evidence is in [validation records](validation.en.md): the three-mode regression matrix, fault-injection coverage, cross-mode migration/rollback drills, and performance benchmarks.
