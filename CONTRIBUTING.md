# Contributing to Davora (达坞)

For reproducible bugs and feature ideas, use [GitHub Issues](https://github.com/ryanzen9/Davora/issues). Report vulnerabilities [privately](SECURITY.md).

1. Branch from `main`. Use Node.js 24 and Bun 1.3.13. Run `bun install --frozen-lockfile`, `bun run db:local` and `bun run dev` from the repository root. Use synthetic data and isolated local storage.
2. Keep the change focused. Add regression tests. For management API changes, update `docs/openapi.json` and run `cd web && bun run generate:api` in a subshell. Never edit generated types manually.
3. From the root run `bun run check`, `(cd web && bun run check)` and `bun run test:https`. For deployment changes also run `bun run deploy --dry-run`. Do not deploy from a pull request.
4. Use Conventional Commits, for example `fix(dav): preserve locks during rename`. Explain how to verify the change and any migration impact. Use redacted screenshots for UI changes.

Keep both READMEs in sync. Include license notices for new assets and dependencies. The [third-party notices](web/public/THIRD-PARTY-NOTICES.txt) cover worker code and bundled assets. Vite generates additional dependency notices at build time.
