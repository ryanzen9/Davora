import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSecureContext } from "node:tls";
import { createInterface } from "node:readline";

const env = process.env;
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
  const migrations = [];
  for (const name of (await readdir("migrations")).filter((n) => /^\d+.*\.sql$/.test(n)).sort()) {
    const sql = await readFile(join("migrations", name), "utf8");
    const statements = sql
      .split(sql.includes("-- davora-statement") ? "-- davora-statement" : ";")
      .map((s) => s.trim())
      .filter((s) => s.replace(/--[^\n]*/g, "").trim());
    migrations.push({ name, statements });
  }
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
  await cp("scripts/workerd/migrate.mjs", join(bundle, "index.js"));
  // A separate invocation with no HTTP listener, using the service's exact bindings and volume.
  execFileSync(binary, ["test", ...args, build], options);
  await rm(join(bundle, "statements.js"));
}

function proxy(port) {
  const server = https.createServer(tls, (req, res) => {
    const headers = {
      ...req.headers,
      "cf-connecting-ip": req.socket.remoteAddress,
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

let child, server;
try {
  await mkdir(state, { recursive: true, mode: 0o700 });
  await migrate();
  await cp(join(output, "assets"), join(root, "assets"), { recursive: true });
  await cp(join(output, "bundle/index.js"), join(bundle, "worker.js"));
  await cp("scripts/workerd/gateway.mjs", join(bundle, "index.js"));
  source.env.DAVORA_GATEWAY = { type: "secret" };
  await writeFile(config, JSON.stringify(source));
  child = spawn(binary, ["serve", ...args, "-s", "http=127.0.0.1:0", "--control-fd=3", build], {
    ...options,
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const exit = once(child, "exit");
  const control = createInterface({ input: child.stdio[3] });
  const [line] = await Promise.race([
    once(control, "line"),
    exit.then(() => {
      throw Error("workerd failed to start");
    }),
  ]);
  const socket = JSON.parse(line);
  if (socket.socket !== "http" || !socket.port) throw Error("Unexpected workerd listener");
  server = proxy(socket.port);
  server.listen(Number(env.DAVORA_PORT || 8787), env.DAVORA_HOST || "127.0.0.1");
  await once(server, "listening");
  console.log("Davora workerd HTTPS listening", server.address());
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    server.close(() => child.kill("SIGTERM"));
    setTimeout(() => {
      server.closeAllConnections();
      child.kill("SIGTERM");
    }, 5000).unref();
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await exit;
  if (!stopping) throw Error("workerd exited unexpectedly");
} finally {
  server?.close();
  child?.kill();
  await rm(build, { recursive: true, force: true });
}
