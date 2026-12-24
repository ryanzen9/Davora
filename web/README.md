# Davora web — live management UI

React/Vite implementation of the [Davora V1 frontend design](https://linear.app/ryanzeng/document/davora-前端设计规范与技术选型-v1-89876154fdd7), using the existing management REST API over the same HTTPS origin. shadcn Nova/Radix primitives, Neutral light/dark token system, Geist, Lucide and Bento work areas remain the UI foundation.

## Local live development

From the repository root (not `web/`):

```sh
bun install --frozen-lockfile
bunx wrangler d1 migrations apply DB --local
bun run dev
```

The root dev script installs the locked frontend dependencies, builds the static files and starts the local Worker with HTTPS. Open the printed HTTPS URL. The local Worker uses only local D1/R2; do not use production credentials or ignore certificate warnings outside the isolated localhost development environment. Initialize the first administrator or sign in. Once signed in, the server's role and capabilities choose the visible menu. Ordinary users only see authorized files and their personal account menu. The independent mock fixtures remain only as contract-shaped regression-test inputs, not production runtime state.

No browser storage holds credentials, tokens or file data. HttpOnly/Secure/SameSite session cookies are created and revoked by the server. Password changes invalidate sessions. The frontend uses the existing API role and directory checks; UI visibility is not authorization. New WebDAV credentials display their secret only once, in ephemeral UI state.

## Contract and boundaries

`src/lib/api/schema.d.ts` is generated directly from `../docs/openapi.json`; do not hand-edit it. `bun run generate:api` regenerates and `bun run check:api` verifies drift. `openapi-fetch` is the typed management API client. Binary transfer uses same-origin browser requests rather than JSON; server enforces 16 MiB and existing same-space/ETag restrictions. The existing API lists one directory at a time; file type quick filters apply only to the loaded directory page, not a global index (no global category-query API yet). A separate backend category endpoint is future work.

Routes `/`, `/files`, `/users`, `/system` are served as SPA navigation; `/api`, `/api/*`, `/dav`, `/dav/*`, `/ping` are Worker-first. Deployment still requires an explicitly triggered production workflow and applied D1 migrations.

## Verify

```sh
cd web
bun install --frozen-lockfile
bun run check
cd ..
bun run check
bun run test:https
```

The HTTPS smoke tests use synthetic accounts and throwaway local D1/R2. They check the real management endpoints and confirm frontend navigation does not shadow API/WebDAV routes.
