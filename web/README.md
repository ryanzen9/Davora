# Davora (达坞) web — live management UI

React/Vite client for the [same-origin management API](../docs/openapi.json). The interface uses shadcn, Radix, Geist and Lucide.

## Local live development

From the repository root (not `web/`):

```sh
bun install --frozen-lockfile
bun run db:local
bun run dev
```

The root dev script installs the locked frontend dependencies, builds the static files and starts the local Worker with HTTPS. Open the printed HTTPS URL. The local Worker uses only local D1/R2; do not use production credentials or ignore certificate warnings outside the isolated localhost development environment. Initialize the first administrator or sign in. Once signed in, the server's role and capabilities choose the visible menu. Ordinary users only see authorized files and their personal account menu. The independent mock fixtures remain only as contract-shaped regression-test inputs, not production runtime state.

No browser storage holds credentials, tokens or file data. HttpOnly/Secure/SameSite session cookies are created and revoked by the server. Password changes invalidate sessions. The frontend uses the existing API role and directory checks; UI visibility is not authorization. New WebDAV credentials display their secret only once, in ephemeral UI state.

## Contract and boundaries

`src/lib/api/schema.d.ts` is generated directly from `../docs/openapi.json`; do not hand-edit it. `bun run generate:api` regenerates and `bun run check:api` verifies drift. `openapi-fetch` is the typed management API client. Binary transfer uses same-origin browser requests rather than JSON; the server streams uploads with a positive Content-Length when the runtime supports it (subject to platform request-body limits), buffers uploads without Content-Length or without streaming support up to 64 MiB (the 64 MiB cap applies only to the buffered path), and enforces existing same-space/ETag, quota pre-check and commit checks. Upload errors in the UI show the file name, a safe reason and a next step, distinguishing application 413/400 responses from platform HTML or empty responses. Category cards query files across the currently authorized directories.

Routes `/`, `/files`, `/users`, `/system` are served as SPA navigation; `/api`, `/api/*`, `/dav`, `/dav/*`, `/ping` are Worker-first. See the [deployment guide](../docs/deployment.en.md) for CLI and CI migrations.

The sidebar's **Links** group exposes the project repository and personal blog as external links that open safely in a new tab and remain reachable as icon buttons when the sidebar is collapsed. The read-only file preview lives under `src/features/files/preview/`. PDF.js and Markdown renderer chunks are lazy-loaded only when those viewers are opened; PDF.js worker, CMaps, standard fonts and WASM assets are copied to `dist/pdfjs/` during `web:build`. Preview requests to `/api/v1/resources/{id}/content?preview=1` are signature-verified by the Worker for safe media types; text and Markdown use bounded Range reads without trusting declared MIME types. See [usage](../docs/usage.md) for format limits, keyboard shortcuts and tested browser behavior.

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
