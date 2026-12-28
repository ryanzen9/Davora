import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { arch, platform, release } from "node:os";
import { dirname } from "node:path";
import { Readable } from "node:stream";

type Flags = Record<string, string | boolean>;

class BenchmarkError extends Error {}

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) throw new BenchmarkError(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (["insecure", "json", "help"].includes(key)) {
      flags[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new BenchmarkError(`Missing value for --${key}`);
    flags[key] = value;
    index++;
  }
  return flags;
}

function required(flags: Flags, key: string): string {
  const value = flags[key];
  if (typeof value !== "string" || !value)
    throw new BenchmarkError(`Missing required option --${key}`);
  return value;
}

function positiveNumber(flags: Flags, key: string, fallback: number, max?: number): number {
  const raw = flags[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (max !== undefined && value > max))
    throw new BenchmarkError(`Invalid --${key}: ${String(raw)}`);
  return value;
}

function positiveInteger(flags: Flags, key: string, fallback: number, max?: number): number {
  const value = positiveNumber(flags, key, fallback, max);
  if (!Number.isInteger(value)) throw new BenchmarkError(`--${key} must be an integer`);
  return value;
}

type HttpResult = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json: <T>() => T;
};

type RequestOptions = {
  headers?: Record<string, string | number>;
  body?: Buffer | Readable;
  insecure?: boolean;
};

function transport(origin: string) {
  return origin.startsWith("https:") ? https : http;
}

function send(
  origin: string,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  const url = new URL(path, origin);
  const client = transport(origin);
  return new Promise((resolve, reject) => {
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method,
        ...(url.protocol === "https:" ? { rejectUnauthorized: !options.insecure } : {}),
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T>() => JSON.parse(body.toString("utf8")) as T,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body instanceof Readable) {
      options.body.on("error", (error) => req.destroy(error));
      options.body.pipe(req);
    } else if (options.body) req.end(options.body);
    else req.end();
  });
}

function expectStatus(result: HttpResult, status: number, label: string): HttpResult {
  if (result.status !== status)
    throw new BenchmarkError(
      `${label} failed: expected HTTP ${status}, received ${result.status}: ${result.body.toString("utf8").slice(0, 300)}`,
    );
  return result;
}

function parseMemoryBytes(text: string): number | null {
  const match = /([0-9]+(?:\.[0-9]+)?)\s*([KMGT]?i?B)/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier =
    unit === "b"
      ? 1
      : unit === "kb" || unit === "kib"
        ? 1024
        : unit === "mb" || unit === "mib"
          ? 1024 ** 2
          : unit === "gb" || unit === "gib"
            ? 1024 ** 3
            : 1024 ** 4;
  return Math.round(value * multiplier);
}

class MemorySampler {
  peakRss = 0;
  baselineRss = 0;
  peakContainer = 0;
  baselineContainer = 0;
  phase = "setup";
  timer: ReturnType<typeof setTimeout> | null = null;
  stopped = false;
  sampling = false;
  container: string | undefined;
  insecure: boolean;
  phases: Record<string, { peakRss: number; peakContainer: number }> = {};

  constructor(container: string | undefined, insecure: boolean) {
    this.container = container;
    this.insecure = insecure;
  }

  private update() {
    const rss = process.memoryUsage().rss;
    this.peakRss = Math.max(this.peakRss, rss);
    const phase = (this.phases[this.phase] ??= {
      peakRss: 0,
      peakContainer: 0,
    });
    phase.peakRss = Math.max(phase.peakRss, rss);
  }

  private async sampleContainer(): Promise<void> {
    if (!this.container) return;
    const output = await new Promise<string | null>((resolve) => {
      execFile(
        "docker",
        ["stats", "--no-stream", "--format", "{{.MemUsage}}", this.container!],
        { timeout: 5000 },
        (error, stdout) => resolve(error ? null : stdout.trim()),
      );
    });
    if (!output) return;
    const bytes = parseMemoryBytes(output.split("/")[0] ?? output);
    if (bytes === null) return;
    this.peakContainer = Math.max(this.peakContainer, bytes);
    const phase = (this.phases[this.phase] ??= { peakRss: 0, peakContainer: 0 });
    phase.peakContainer = Math.max(phase.peakContainer, bytes);
  }

  async start(): Promise<void> {
    const rss = process.memoryUsage().rss;
    this.baselineRss = rss;
    this.peakRss = rss;
    if (this.container) {
      await this.sampleContainer();
      this.baselineContainer = this.peakContainer;
    }
    this.update();
    const loop = async () => {
      if (this.stopped) return;
      if (!this.sampling) {
        this.sampling = true;
        try {
          this.update();
          await this.sampleContainer();
        } finally {
          this.sampling = false;
        }
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), 150);
    };
    this.timer = setTimeout(() => void loop(), 150);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await new Promise((resolve) => setTimeout(resolve, 200));
    this.update();
    await this.sampleContainer();
  }

  setPhase(phase: string) {
    this.phase = phase;
    this.update();
  }

  report() {
    return {
      clientRss: {
        baselineBytes: this.baselineRss,
        peakBytes: this.peakRss,
        deltaBytes: Math.max(0, this.peakRss - this.baselineRss),
        phases: Object.fromEntries(
          Object.entries(this.phases).map(([name, value]) => [
            name,
            {
              peakBytes: value.peakRss,
              deltaBytes: Math.max(0, value.peakRss - this.baselineRss),
            },
          ]),
        ),
      },
      serverContainer: this.container
        ? {
            name: this.container,
            available: this.peakContainer > 0,
            baselineBytes: this.baselineContainer,
            peakBytes: this.peakContainer,
            deltaBytes: Math.max(0, this.peakContainer - this.baselineContainer),
            phases: Object.fromEntries(
              Object.entries(this.phases).map(([name, value]) => [
                name,
                {
                  peakBytes: value.peakContainer,
                  deltaBytes: Math.max(0, value.peakContainer - this.baselineContainer),
                },
              ]),
            ),
          }
        : null,
    };
  }
}

function summarizeMs(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const percentile = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]!;
  return {
    count: sorted.length,
    minMs: round(sorted[0]!),
    meanMs: round(sorted.reduce((total, value) => total + value, 0) / sorted.length),
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    maxMs: round(sorted.at(-1)!),
  };
}

const CHUNK = 64 * 1024;

class UploadStream extends Readable {
  offset = 0;
  hash = createHash("sha256");
  totalBytes: number;
  constructor(totalBytes: number) {
    super({ highWaterMark: CHUNK * 2 });
    this.totalBytes = totalBytes;
  }
  get sha256() {
    return this.hash.copy().digest("hex");
  }
  _read(): void {
    if (this.offset >= this.totalBytes) {
      this.push(null);
      return;
    }
    const size = Math.min(CHUNK, this.totalBytes - this.offset);
    const buffer = Buffer.allocUnsafe(size);
    const seed = this.offset;
    for (let index = 0; index < size; index++) {
      buffer[index] = ((seed + index) * 31 + 7) & 255;
    }
    this.offset += size;
    this.hash.update(buffer);
    this.push(buffer);
  }
}

async function measureDownload(
  origin: string,
  path: string,
  auth: string,
  insecure: boolean,
): Promise<{ bytes: number; sha256: string; seconds: number }> {
  const url = new URL(path, origin);
  const client = transport(origin);
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: "GET",
        ...(url.protocol === "https:" ? { rejectUnauthorized: !insecure } : {}),
        headers: { Authorization: auth },
      },
      (res) => {
        if (res.statusCode !== 200) {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            reject(
              new BenchmarkError(
                `Download failed with HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`,
              ),
            ),
          );
          return;
        }
        const hash = createHash("sha256");
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          hash.update(chunk);
        });
        res.on("end", () =>
          resolve({
            bytes,
            sha256: hash.digest("hex"),
            seconds: (performance.now() - started) / 1000,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    console.log(`Usage: bun run benchmark --url URL --user USER --password PASS [options]

Options:
  --profile loopback|lan|public|custom  Network condition label (default: loopback)
  --label TEXT                          Extra run label (for example standalone-docker)
  --large-mb NUMBER                     Large file size in MiB (default: 32)
  --files NUMBER                        Directory entry count for listing latency (default: 50, max 200)
  --iterations NUMBER                   Listing request iterations (default: 20)
  --container NAME                      Optional Docker container name for peak memory sampling
  --insecure                            Accept a self-signed local certificate
  --output FILE                         Write the JSON result to a file
  --json                                Print the JSON result instead of the summary lines

Password can also come from DAVORA_BENCH_PASSWORD.`);
    return;
  }
  const baseUrl = required(flags, "url");
  const url = new URL(baseUrl);
  const origin = url.origin;
  const insecure = flags.insecure === true;
  const profile = typeof flags.profile === "string" ? flags.profile : "loopback";
  if (!["loopback", "lan", "public", "custom"].includes(profile))
    throw new BenchmarkError("--profile must be loopback, lan, public or custom");
  const label = typeof flags.label === "string" ? flags.label : origin;
  const username = required(flags, "user");
  const password =
    typeof flags.password === "string" && flags.password
      ? flags.password
      : process.env.DAVORA_BENCH_PASSWORD;
  if (!password) throw new BenchmarkError("Provide --password or set DAVORA_BENCH_PASSWORD");
  const largeBytes = Math.round(positiveNumber(flags, "large-mb", 32, 1024) * 1024 * 1024);
  const fileCount = positiveInteger(flags, "files", 50, 200);
  const iterations = positiveInteger(flags, "iterations", 20, 500);
  const container = typeof flags.container === "string" ? flags.container : undefined;
  const sampler = new MemorySampler(container, insecure);
  const directory = `davora-bench-${randomUUID().slice(0, 8)}`;
  const davBase = `/dav/${directory}/`;
  let cookie: string | null = null;
  let credentialId: string | null = null;
  let davAuth: string | null = null;
  let directoryReady = false;
  let largeUploaded = false;
  try {
    await sampler.start();
    const loginRes = expectStatus(
      await send(origin, "POST", "/api/v1/auth/login", {
        insecure,
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: Buffer.from(JSON.stringify({ username, password })),
      }),
      200,
      "login",
    );
    const setCookies = loginRes.headers["set-cookie"] ?? [];
    const session = setCookies.find((value) => value.startsWith("__Host-davora_session="));
    if (!session) throw new BenchmarkError("Login did not return a session cookie");
    cookie = session.split(";")[0]!;
    const credentialRes = expectStatus(
      await send(origin, "POST", "/api/v1/credentials", {
        insecure,
        headers: {
          Origin: origin,
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: Buffer.from(
          JSON.stringify({ label: `benchmark-${directory}`, scope: "/", permission: "write" }),
        ),
      }),
      201,
      "create benchmark DAV credential",
    );
    const credential = credentialRes.json<{
      credential: { id: string; secret: string };
    }>().credential;
    credentialId = credential.id;
    davAuth = "Basic " + Buffer.from(`${username}:${credential.secret}`).toString("base64");

    expectStatus(
      await send(origin, "MKCOL", davBase, {
        insecure,
        headers: { Authorization: davAuth },
      }),
      201,
      "create benchmark directory",
    );
    directoryReady = true;
    for (let index = 0; index < fileCount; index++) {
      expectStatus(
        await send(origin, "PUT", `${davBase}file-${String(index).padStart(3, "0")}.txt`, {
          insecure,
          headers: { Authorization: davAuth },
          body: Buffer.from("x"),
        }),
        201,
        "seed listing file",
      );
    }

    const rootRes = expectStatus(
      await send(origin, "GET", "/api/v1/resources", {
        insecure,
        headers: { Cookie: cookie },
      }),
      200,
      "resolve owner root",
    );
    const rootId = rootRes.json<{ items: { id: string }[] }>().items[0]?.id;
    if (!rootId) throw new BenchmarkError("Owner root directory not found");
    const rootChildren = expectStatus(
      await send(origin, "GET", `/api/v1/resources?parentId=${rootId}&limit=100`, {
        insecure,
        headers: { Cookie: cookie },
      }),
      200,
      "resolve benchmark directory",
    );
    const benchEntry = rootChildren
      .json<{ items: { id: string; name: string }[] }>()
      .items.find((item) => item.name === directory);
    if (!benchEntry) throw new BenchmarkError("Benchmark directory not found through REST");

    const propfindTimes: number[] = [];
    const restTimes: number[] = [];
    for (let iteration = 0; iteration < iterations; iteration++) {
      let started = performance.now();
      expectStatus(
        await send(origin, "PROPFIND", davBase, {
          insecure,
          headers: { Authorization: davAuth, Depth: "1" },
        }),
        207,
        "PROPFIND listing",
      );
      propfindTimes.push(performance.now() - started);
      started = performance.now();
      expectStatus(
        await send(origin, "GET", `/api/v1/resources?parentId=${benchEntry.id}&limit=100`, {
          insecure,
          headers: { Cookie: cookie },
        }),
        200,
        "REST listing",
      );
      restTimes.push(performance.now() - started);
    }

    const uploadStream = new UploadStream(largeBytes);
    const largePath = `${davBase}large.bin`;
    const uploadStarted = performance.now();
    expectStatus(
      await send(origin, "PUT", largePath, {
        insecure,
        headers: {
          Authorization: davAuth,
          "Content-Length": largeBytes,
          "Content-Type": "application/octet-stream",
        },
        body: uploadStream,
      }),
      201,
      "large upload",
    );
    const uploadSeconds = (performance.now() - uploadStarted) / 1000;
    const expectedSha = uploadStream.sha256;
    largeUploaded = true;

    const download = await measureDownload(origin, largePath, davAuth, insecure);
    if (download.bytes !== largeBytes)
      throw new BenchmarkError(`Downloaded ${download.bytes} bytes, expected ${largeBytes} bytes`);
    if (download.sha256 !== expectedSha)
      throw new BenchmarkError("Downloaded checksum does not match uploaded content");
    await sampler.stop();

    const report = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      profile,
      label,
      origin,
      environment: {
        platform: platform(),
        arch: arch(),
        osRelease: release(),
        node: process.version,
      },
      workload: {
        directoryFiles: fileCount,
        listIterations: iterations,
        largeFileBytes: largeBytes,
      },
      listing: {
        propfind: summarizeMs(propfindTimes),
        rest: summarizeMs(restTimes),
      },
      throughput: {
        uploadBytes: largeBytes,
        uploadSeconds: Math.round(uploadSeconds * 1000) / 1000,
        uploadMiBPerSecond: Math.round((largeBytes / 1024 / 1024 / uploadSeconds) * 100) / 100,
        downloadBytes: download.bytes,
        downloadSeconds: Math.round(download.seconds * 1000) / 1000,
        downloadMiBPerSecond:
          Math.round((download.bytes / 1024 / 1024 / download.seconds) * 100) / 100,
        checksumVerified: true,
      },
      memory: sampler.report(),
    };
    if (typeof flags.output === "string") {
      await mkdir(dirname(flags.output), { recursive: true });
      await writeFile(flags.output, JSON.stringify(report, null, 2) + "\n");
    }
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark ${label} [${profile}] ${origin}`);
      console.log(
        `Listing PROPFIND: mean ${report.listing.propfind.meanMs} ms, p50 ${report.listing.propfind.p50Ms} ms, p95 ${report.listing.propfind.p95Ms} ms (${fileCount} entries)`,
      );
      console.log(
        `Listing REST:     mean ${report.listing.rest.meanMs} ms, p50 ${report.listing.rest.p50Ms} ms, p95 ${report.listing.rest.p95Ms} ms`,
      );
      console.log(
        `Large file ${Math.round(largeBytes / 1024 / 1024)} MiB: upload ${report.throughput.uploadMiBPerSecond} MiB/s, download ${report.throughput.downloadMiBPerSecond} MiB/s (checksum verified)`,
      );
      console.log(
        `Client RSS peak: ${(report.memory.clientRss.peakBytes / 1024 / 1024).toFixed(1)} MiB (delta ${(report.memory.clientRss.deltaBytes / 1024 / 1024).toFixed(1)} MiB)`,
      );
      if (report.memory.serverContainer)
        console.log(
          `Server container peak: ${(report.memory.serverContainer.peakBytes / 1024 / 1024).toFixed(1)} MiB (delta ${(report.memory.serverContainer.deltaBytes / 1024 / 1024).toFixed(1)} MiB)${report.memory.serverContainer.available ? "" : " — docker stats unavailable"}`,
        );
      if (typeof flags.output === "string") console.log(`JSON report: ${flags.output}`);
    }
  } finally {
    try {
      await sampler.stop();
    } catch {
      // Preserve the original benchmark failure.
    }
    if (davAuth && directoryReady) {
      try {
        await send(origin, "DELETE", `/dav/${directory}`, {
          insecure,
          headers: { Authorization: davAuth },
        });
      } catch {
        // Best-effort cleanup of the isolated benchmark directory.
      }
    } else if (davAuth && largeUploaded) {
      try {
        await send(origin, "DELETE", `/dav/${directory}/large.bin`, {
          insecure,
          headers: { Authorization: davAuth },
        });
      } catch {
        // Best-effort cleanup.
      }
    }
    if (credentialId && cookie) {
      try {
        await send(origin, "DELETE", `/api/v1/credentials/${credentialId}`, {
          insecure,
          headers: { Origin: origin, Cookie: cookie },
        });
      } catch {
        // Best-effort credential revocation.
      }
    }
  }
}

main().catch((error) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
