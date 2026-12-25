import { bindings, defineConfig, triggers } from "cf/config";

// cf requires a valid UUID even for a local-only D1 database.
export const localDatabaseId = "00000000-0000-4000-8000-000000000001";

export default defineConfig(({ mode }) => {
  const local = mode === undefined || mode === "development" || mode === "test";
  const target = local ? undefined : process.env.DAVORA_BUILD_TARGET;
  if (!local && !target)
    throw Error("Use bun run build or bun run deploy to include assets and migrations");
  const remote = target === "remote";
  const domain = remote && process.env.DAVORA_CUSTOM_DOMAIN;
  const id = remote ? process.env.DAVORA_DEPLOY_DB : undefined;
  if (remote && (!id || id === localDatabaseId)) throw Error("Missing remote database UUID");
  return {
    worker: {
      name: remote ? process.env.DAVORA_WORKER! : "davora",
      ...(domain ? { workersDev: false, domains: [domain] } : {}),
      previewUrls: false,
      compatibilityDate: "2026-12-17",
      entrypoint: "src/index.ts",
      // Enable Workers Logs with query string redaction for deployment diagnostics.
      observability: {
        redactQueryString: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: true,
        },
      },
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
          name: remote ? process.env.DAVORA_DB_NAME! : "davora",
          id: local ? localDatabaseId : id,
        }),
        FILES: bindings.r2({
          name: remote ? process.env.DAVORA_BUCKET! : "davora-files",
        }),
      },
    },
  };
});
