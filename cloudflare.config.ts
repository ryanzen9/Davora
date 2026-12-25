import { bindings, defineConfig, triggers } from "cf/config";

// cf requires a valid UUID even for a local-only D1 database.
export const localDatabaseId = "00000000-0000-4000-8000-000000000001";

export default defineConfig({
  worker: {
    name: "davora",
    compatibilityDate: "2026-12-17",
    entrypoint: "src/index.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*", "/dav", "/dav/*", "/ping"],
    },
    triggers: [
      triggers.scheduled({
        schedule: "0 3 * * *",
      }),
    ],
    env: {
      DB: bindings.d1({
        name: "davora",
        id: process.env.DAVORA_DEPLOY_DB || localDatabaseId,
      }),
      FILES: bindings.r2({
        name: "davora-files",
      }),
    },
  },
});
