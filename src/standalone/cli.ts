import { readFileSync } from "node:fs";
import { createStandaloneServer, type StandaloneTlsOptions } from "./server.ts";

function parsePort(value: string | undefined): number {
  if (!value) return 8787;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid DAVORA_PORT: ${value}`);
  }
  return port;
}

function readTlsOptions(): StandaloneTlsOptions | undefined {
  const certPath = process.env.DAVORA_TLS_CERT;
  const keyPath = process.env.DAVORA_TLS_KEY;
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) {
    throw new Error("Both DAVORA_TLS_CERT and DAVORA_TLS_KEY must be set together");
  }
  return {
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
  };
}

const server = await createStandaloneServer({
  host: process.env.DAVORA_HOST || "127.0.0.1",
  port: parsePort(process.env.DAVORA_PORT),
  dbPath: process.env.DAVORA_DB_PATH || "./data/database/davora.sqlite",
  filesDir: process.env.DAVORA_FILES_DIR || "./data/files",
  tempDir: process.env.DAVORA_TEMP_DIR || undefined,
  staticDir: process.env.DAVORA_STATIC_DIR ?? "./web/dist",
  adminToken: process.env.DAVORA_ADMIN_TOKEN || undefined,
  proxySecret: process.env.DAVORA_PROXY_SECRET,
  trustProxy: process.env.DAVORA_TRUST_PROXY === "1" || process.env.DAVORA_TRUST_PROXY === "true",
  tls: readTlsOptions(),
});

console.log(`Davora Standalone listening on ${server.origin}`);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  try {
    await server.close();
    process.exit(0);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
