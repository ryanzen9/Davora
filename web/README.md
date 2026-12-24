# Davora web — mock prototype (RYA-13)

A React/Vite implementation of the [Davora V1 frontend design](https://linear.app/ryanzeng/document/davora-前端设计规范与技术选型-v1-89876154fdd7). **This is a local-only mock review build, not the production management application.** No REST/WebDAV requests, passwords, actual binary uploads, persistent accounts, or deployment are involved.

## Run

From the repository root:

```sh
cd web
bun install --frozen-lockfile
bun run dev
```

Open the loopback URL printed by Vite. The Files page starts in the mock administrator's own directory; use the All directories breadcrumb to see the global roots. The account menu switches between the administrator and an ordinary member with one read-only directory grant, toggles theme and resets all mock data. The Users and System routes redirect to Files when previewing the member.

## Contract

`src/lib/api/schema.d.ts` is generated directly from `../docs/openapi.json`; do not hand-edit it. `src/lib/api/mock.ts` imports its schemas and response types, and the list projections return generated response types. Client-only category/navigation and local workspace state are not backend models. `bun run generate:api` regenerates, and `bun run check:api` fails if the schema changes without regeneration.

- Files: mock classification across authorized fixtures, sorting, directory navigation, right-click/action menus, selected-item details, local create/rename/copy/move/delete, and upload metadata only (16 MiB limit). Download is intentionally a mock feedback action; no file bytes are stored. Cross-space relocation and read-only writes are rejected.
- Users: account table, create mock ordinary users, enable/disable, quotas, access and device lists; grant editing, password changes and credential generation are future API work.
- System: contract-shaped status, logical metrics and audit fixtures. Values are local examples, not live service health.
- All mutations reset on refresh or reset command, except the harmless theme preference and official sidebar layout cookie. The preview role is not an authentication mechanism. The mock screens must not be served as production management UI.

## Verify

```sh
bun run check
```

Checks generated contract drift, TypeScript, mock behavior and production Vite build. Official shadcn Nova/Radix primitives are generated in `src/components/ui/`; theme overrides live in `src/index.css` rather than modifying primitives. Backend and frontend stay independent; Workers Static Assets integration is intentionally deferred until the real API integration is designed.
