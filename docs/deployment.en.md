# Deploy Davora (达坞)

[简体中文](deployment.md) · [Quick start](../README.en.md)

Each instance needs its own Worker, D1 database (`DB`) and private R2 bucket (`FILES`). Enable R2 first. Review [pricing](https://developers.cloudflare.com/workers/platform/pricing/) and limits for Worker CPU, database operations, storage and requests.

## Protect first setup

**The first successful visitor can create the administrator.** No setup token is required. Check older installations after upgrading too.

Before publishing, reserve an unused hostname in your Cloudflare zone. Create a self-hosted Cloudflare Access application covering the entire hostname, allowing only your administrator identity. Check for bypass rules. Custom domain deployments disable workers.dev and preview URLs. Use [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) only if you can restrict the endpoint before publication. If the wizard cannot do this, use a protected custom hostname and the CLI.

Confirm that an unauthorized browser cannot reach either the homepage or `/api/v1/setup/status`. Sign in through Access, create the administrator, check that `initialized` is true, sign out and back in. Check all alternate hostnames. Only then consider opening `/dav/*` to clients that cannot complete browser authentication. Keep Davora authentication enabled and R2 private.

## Deploy button

[Connect GitHub to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora). Select your own account, repository and unique Worker name. Use a branch containing the deployment scripts. **Override the [default cf commands](https://developers.cloudflare.com/workers/platform/deploy-buttons/#repositories-that-use-cf)**. They skip the web build and migrations and the production build guard will stop them.

- Use the repository root, Node 24 and Bun 1.3.13. Build with `bun install --frozen-lockfile && bun run build`.
- Deploy with `bun run deploy --create` once, then `bun run deploy`. Provide the variables below at deploy time. The deployment script rebuilds for the verified bindings. Restrict secrets to trusted production branches.
- Avoid duplicate provisioning. If resources already exist, bind them explicitly. If the wizard cannot configure commands, permissions or access controls, stop and use the CLI.

## CLI

```sh
bun install --frozen-lockfile
bun run deploy --dry-run
```

The dry run builds locally without contacting account resources. Supply `CLOUDFLARE_API_TOKEN` through a secret store. Limit access to the target account, with required account read and Workers Scripts, D1 and Workers R2 Storage edit permissions. Custom domains also require zone read and Workers Routes edit permissions for the target zone. Check the [CI guide](https://developers.cloudflare.com/cf/ci/). Never commit secrets.

For local use, run `bunx cf auth login`, unset `CLOUDFLARE_API_TOKEN` and set `DAVORA_USE_CF_LOGIN=1`. The script checks your login and target account. For automated probes behind Access, configure a Service Auth policy for this host only. Verify the target origin before supplying short-lived `DAVORA_ACCESS_ID` and `DAVORA_ACCESS_SECRET` through a secret store.

```sh
export CLOUDFLARE_ACCOUNT_ID='<32 hex digits>'
export DAVORA_WORKER='my-davora'
export DAVORA_ORIGIN='https://files.example.org'
export DAVORA_CUSTOM_DOMAIN='files.example.org'
# Remote operation. Check the account, names and Access policy first.
bun run deploy --create
```

For workers.dev unset `DAVORA_CUSTOM_DOMAIN` and set `DAVORA_ORIGIN` to `https://<worker>.<subdomain>.workers.dev` without a trailing slash. Otherwise cf binds the confirmed custom domain. The database defaults to the Worker name, the bucket to that name plus `-files`. Override with `DAVORA_DB_NAME` and `DAVORA_BUCKET`. Use 3–63 lowercase letters, digits or internal hyphens.

For existing resources set `D1_DATABASE_ID` to the actual UUID, specify matching names and run `bun run deploy`. An existing Worker must have a single active version with matching bindings. The script can infer the UUID from it. After partial provisioning, inspect resources, complete missing ones and bind explicitly. If an empty Worker has no active version, use a fresh name.

The script checks private bucket settings and build bindings, applies pending D1 migrations in order (0001–0009 and later), checks for pending SQL and publishes only on success. Investigate permission or migration failures before retrying. Earlier migrations may have committed.

Verify `/ping` returns `pong`, `/api/v1/setup/status` returns a boolean `initialized` and the homepage loads. Access or DNS propagation may block automated probes after deployment. This reports failure without rollback. Keep Access enabled and check in an authorized browser. Upload a sample file, download it and compare it with a WebDAV read. An isolated workers.dev instance passed initial CLI deployment, Access service authentication and data retention checks after redeployment. The hosted wizard has not been tested end to end.

## Upgrades and recovery

Record the commit, bindings, policies and migration state. Pause writes and scheduled cleanup. Export D1 including migration history and copy R2 objects with their original keys and metadata at the same point in time, or use the [migration tool](migration.en.md) to export a versioned archive with per-object SHA-256 verification from a restricted entrypoint (`node scripts/migrate.ts export ...`). Encrypt backups and test restores separately. Davora has no automatic backup.

Review SQL compatibility. Reuse the same variables and run `bun run deploy`. Verify existing users, permissions, downloads, WebDAV and the daily 03:00 UTC trigger. Never edit applied migrations. Roll back code only if the schema is compatible. Otherwise restore both stores into isolated resources, deploy the matching commit with a new Worker and explicit UUID, verify privately and then switch traffic; alternatively import the archive into a fresh self-hosted or Workers instance and verify before switching. Retain the originals and review restored credentials. See [migration, backup and recovery](migration.en.md) for cross-mode steps and known limitations.

For GitHub Actions, provision first. Set matching variables including a pinned D1 UUID in the `production` environment and store the token as a secret. Manually run the Davora workflow on main. Both checks must pass. Disable competing deployments from Workers Builds.
