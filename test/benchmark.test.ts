import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createStandaloneServer } from "../src/standalone/server.ts";

async function generateTls(dir: string) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  return { cert: await readFile(certPath), key: await readFile(keyPath) };
}

function runBenchmark(
  args: string[],
  password: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["scripts/benchmark.ts", ...args], {
    cwd: resolve("."),
    env: { ...process.env, DAVORA_BENCH_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  return new Promise((resolveExit) => {
    child.on("exit", (code) => resolveExit({ code: code ?? 1, stdout, stderr }));
    child.on("error", () => resolveExit({ code: 1, stdout, stderr }));
  });
}

it("benchmark script measures listing, large-file throughput and memory against HTTPS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-benchmark-"));
  const tls = await generateTls(dir);
  const output = join(dir, "report.json");
  const password = "benchmark-password-2026";
  const server = await createStandaloneServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "database", "davora.sqlite"),
    filesDir: join(dir, "files"),
    tempDir: join(dir, "tmp"),
    staticDir: null,
    tls,
    maintenanceSchedule: false,
  });
  try {
    const setup = await new Promise<number>((resolveSetup, reject) => {
      const req = https.request(
        server.origin + "/api/v1/setup",
        {
          method: "POST",
          rejectUnauthorized: false,
          headers: { Origin: server.origin, "Content-Type": "application/json" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolveSetup(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ username: "admin", password }));
    });
    assert.equal(setup, 201);
    const result = await runBenchmark(
      [
        "--url",
        server.origin,
        "--user",
        "admin",
        "--profile",
        "loopback",
        "--label",
        "unit-standalone",
        "--files",
        "3",
        "--iterations",
        "2",
        "--large-mb",
        "1",
        "--insecure",
        "--output",
        output,
      ],
      password,
    );
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const report = JSON.parse(await readFile(output, "utf8"));
    assert.equal(report.profile, "loopback");
    assert.equal(report.label, "unit-standalone");
    assert.equal(report.workload.directoryFiles, 3);
    assert.equal(report.workload.listIterations, 2);
    assert.equal(report.listing.propfind.count, 2);
    assert.equal(report.listing.rest.count, 2);
    assert.ok(report.listing.propfind.meanMs >= 0);
    assert.equal(report.throughput.checksumVerified, true);
    assert.equal(report.throughput.uploadBytes, 1024 * 1024);
    assert.ok(report.throughput.uploadMiBPerSecond > 0);
    assert.ok(report.throughput.downloadMiBPerSecond > 0);
    assert.ok(report.memory.clientRss.peakBytes > 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
