import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSecureContext } from "node:tls";
import { createInterface } from "node:readline";
import { connectionIp } from "../../src/runtime/proxy.ts";
import { readD1Migrations } from "../../src/storage/migrations.ts";
import { terminate } from "./stop.mjs";

const env = process.env;
if (!env.DAVORA_TLS_CERT || !env.DAVORA_TLS_KEY)
  throw Error("Both DAVORA_TLS_CERT and DAVORA_TLS_KEY must be set together");
const port = Number(env.DAVORA_PORT || 8787);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw Error("Invalid DAVORA_PORT: " + env.DAVORA_PORT);
const binary = resolve("node_modules/.bin/workerd");
const output = ".cloudflare/output/v1/workers/default";
const source = JSON.parse(await readFile(join(output, "worker.config.json"), "utf8"));
const state = resolve(env.DAVORA_WORKERD_DATA || "data/workerd");
const gateway = randomUUID();
const memory = Number(env.WORKERD_ISOLATE_MEMORY_MB || 256);
if (!Number.isInteger(memory) || memory < 128 || memory > 3584)
  throw Error("Invalid isolate memory limit");
const options = {
  env: { WORKERD_ISOLATE_MEMORY_MB: String(memory), DAVORA_GATEWAY: gateway },
  stdio: "inherit",
};
const args = ["--experimental", "--data-dir", state];
const tls = { cert: await readFile(env.DAVORA_TLS_CERT), key: await readFile(env.DAVORA_TLS_KEY) };
createSecureContext(tls);
if (
  source.manifest.mainModule !== "index.js" ||
  source.env.DB?.type !== "d1" ||
  source.env.FILES?.type !== "r2"
) {
  throw Error("Expected Davora cf build. Run bun run build first.");
}
const build = await mkdtemp(join(tmpdir(), "davora-workerd-"));
const root = join(build, output);
const bundle = join(root, "bundle");
const config = join(root, "worker.config.json");

async function migrate() {
  const migrations = readD1Migrations();
  await mkdir(bundle, { recursive: true });
  await writeFile(
    config,
    JSON.stringify({
      name: source.name,
      compatibilityDate: source.compatibilityDate,
      env: source.env,
      manifest: source.manifest,
    }),
  );
  await writeFile(join(bundle, "statements.js"), "export default " + JSON.stringify(migrations));
  await cp(new URL("./migrate.mjs", import.meta.url), join(bundle, "index.js"));
  // A separate invocation with no HTTP listener, using the service's exact bindings and volume.
  if (stopping) return;
  child = spawn(binary, ["test", "-s", "http=127.0.0.1:0", ...args, build], options);
  const [code] = await once(child, "exit");
  if (code !== 0 && !stopping) throw Error("workerd migrations failed");
  child = undefined;
  await rm(join(bundle, "statements.js"));
}

function proxy(port) {
  const server = https.createServer(tls, (req, res) => {
    const clientIp = connectionIp(req, env.DAVORA_PROXY_SECRET);
    if (!clientIp) return res.writeHead(403, { Connection: "close" }).end();
    const headers = {
      ...req.headers,
      "cf-connecting-ip": clientIp,
      "x-davora-gateway": gateway,
    };
    delete headers.connection;
    delete headers["proxy-connection"];
    delete headers.upgrade;
    delete headers.expect;
    delete headers["x-forwarded-proto"];
    if (!req.url.startsWith("/") || req.url.startsWith("//")) return res.writeHead(400).end();
    const upstream = http.request(
      { host: "127.0.0.1", port, method: req.method, path: req.url, headers },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.on("error", () => res.destroy()).pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.on("close", () => upstream.destroy());
    upstream.setTimeout(300000, () => upstream.destroy());
    req.on("error", () => upstream.destroy()).pipe(upstream);
  });
  server.requestTimeout = 0;
  server.setTimeout(300000);
  return server;
}

let child, server, shutdown;
let stopping = false;
async function close() {
  if (server) {
    const timer = setTimeout(() => server.closeAllConnections(), 5000);
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(timer);
  }
  await terminate(child, 5000);
}
function stop() {
  stopping = true;
  shutdown ??= close();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

async function run() {
  await mkdir(state, { recursive: true, mode: 0o700 });
  await migrate();
  if (stopping) return;
  await cp(join(output, "assets"), join(root, "assets"), { recursive: true });
  await cp(join(output, "bundle/index.js"), join(bundle, "worker.js"));
  await cp(new URL("./gateway.mjs", import.meta.url), join(bundle, "index.js"));
  source.env.DAVORA_GATEWAY = { type: "secret" };
  await writeFile(config, JSON.stringify(source));
  if (stopping) return;
  child = spawn(binary, ["serve", ...args, "-s", "http=127.0.0.1:0", "--control-fd=3", build], {
    ...options,
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const exit = once(child, "exit");
  const control = createInterface({ input: child.stdio[3] });
  const [line] = await Promise.race([once(control, "line"), exit.then(() => [])]);
  if (stopping) return;
  if (!line) throw Error("workerd failed to start");
  const socket = JSON.parse(line);
  if (socket.socket !== "http" || !socket.port) throw Error("Unexpected workerd listener");
  server = proxy(socket.port);
  server.listen(port, env.DAVORA_HOST || "127.0.0.1");
  await Promise.race([once(server, "listening"), exit]);
  if (stopping) return;
  console.log("Davora workerd HTTPS listening", server.address());
  await exit;
  if (!stopping) throw Error("workerd exited unexpectedly");
}

try {
  await run();
} finally {
  stop();
  try {
    await shutdown;
  } finally {
    await rm(build, { recursive: true, force: true });
  }
}
