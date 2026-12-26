import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pipeUploadStream } from "../src/dav/upload.ts";
import { createStandaloneServer } from "../src/standalone/server.ts";

const PASSWORD = "standalone-stream-password";
const OVER_64_MIB = 65 * 1024 * 1024 + 321;
const CHUNK_SIZE = 1024 * 1024;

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

function makePatternChunk(size: number, index: number): Uint8Array {
  const buf = new Uint8Array(size);
  const seed = (index * 37 + 13) & 255;
  buf.fill(seed);
  if (size >= 4) {
    buf[0] = index & 255;
    buf[1] = (index >> 8) & 255;
    buf[size - 1] = (seed ^ 0x5a) & 255;
  }
  return buf;
}

function httpsRequest(
  origin: string,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: Buffer | string;
    json?: object;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const url = new URL(path, origin);
  const payload =
    options.json !== undefined
      ? Buffer.from(JSON.stringify(options.json))
      : options.body !== undefined
        ? Buffer.from(options.body)
        : undefined;
  return new Promise((resolve, reject) => {
    const req = https.request(
      url.href,
      {
        method,
        rejectUnauthorized: false,
        headers: {
          Origin: origin,
          ...(payload
            ? {
                "Content-Type":
                  options.json !== undefined ? "application/json" : "application/octet-stream",
                "Content-Length": String(payload.byteLength),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function streamUpload(
  origin: string,
  path: string,
  totalBytes: number,
  auth: string,
  knownLength: boolean,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string; sha256: string }> {
  const url = new URL(path, origin);
  const hash = createHash("sha256");
  return new Promise((resolve, reject) => {
    const req = https.request(
      url.href,
      {
        method: "PUT",
        rejectUnauthorized: false,
        headers: {
          Authorization: auth,
          "Content-Type": "application/octet-stream",
          ...(knownLength ? { "Content-Length": String(totalBytes) } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => {
          body += c.toString("utf8");
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, unknown>,
            body,
            sha256: hash.digest("hex"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    let sent = 0;
    let index = 0;
    const pump = () => {
      while (sent < totalBytes) {
        const size = Math.min(CHUNK_SIZE, totalBytes - sent);
        const chunk = makePatternChunk(size, index++);
        hash.update(chunk);
        sent += size;
        if (!req.write(chunk)) {
          req.once("drain", pump);
          return;
        }
      }
      req.end();
    };
    pump();
  });
}

async function downloadSha256(
  origin: string,
  path: string,
  auth: string,
): Promise<{ status: number; size: number; sha256: string }> {
  const url = new URL(path, origin);
  const hash = createHash("sha256");
  return new Promise((resolve, reject) => {
    const req = https.request(
      url.href,
      {
        method: "GET",
        rejectUnauthorized: false,
        headers: { Authorization: auth },
      },
      (res) => {
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.byteLength;
          hash.update(c);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            size,
            sha256: hash.digest("hex"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForEmptyTemp(tempDir: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const files = await readdir(tempDir);
    if (files.length === 0) return;
    await delay(50);
  }
  assert.deepEqual(await readdir(tempDir), [], "Temp directory must have no leftover files");
}

it("streams known- and unknown-length uploads over 64 MiB with low heap growth, Range reads, and fault recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-standalone-stream-"));
  const tls = await generateTls(dir);
  const dbPath = join(dir, "database", "davora.sqlite");
  const filesDir = join(dir, "files");
  const tempDir = join(dir, "tmp");
  let simulateDiskFull = false;
  let diskWrittenForFault = 0;

  const server = await createStandaloneServer({
    host: "127.0.0.1",
    port: 0,
    dbPath,
    filesDir,
    tempDir,
    staticDir: null,
    tls,
    maintenanceSchedule: false,
    async writeChunkHook(handle, chunk) {
      if (simulateDiskFull) {
        diskWrittenForFault += chunk.byteLength;
        if (diskWrittenForFault > 512 * 1024) {
          const error = new Error("No space left on device") as NodeJS.ErrnoException;
          error.code = "ENOSPC";
          throw error;
        }
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error("Short write");
        offset += bytesWritten;
      }
    },
  });

  try {
    const setupRes = await httpsRequest(server.origin, "POST", "/api/v1/setup", {
      json: { username: "admin", password: PASSWORD },
    });
    assert.equal(setupRes.status, 201);
    const cookieHeader = (setupRes.headers["set-cookie"] as string[])[0].split(";")[0];
    const credRes = await httpsRequest(server.origin, "POST", "/api/v1/credentials", {
      headers: { Cookie: cookieHeader },
      json: { label: "stream", scope: "/", permission: "write" },
    });
    assert.equal(credRes.status, 201);
    const cred = JSON.parse(credRes.body.toString("utf8")).credential as { secret: string };
    const auth = "Basic " + Buffer.from(`admin:${cred.secret}`).toString("base64");
    const adminId = JSON.parse(setupRes.body.toString("utf8")).user.id as string;

    // 1) Known-length > 64 MiB streaming upload + checksum + Range read.
    const heapBeforeKnown = process.memoryUsage().heapUsed;
    const knownRes = await streamUpload(
      server.origin,
      "/dav/large-known.bin",
      OVER_64_MIB,
      auth,
      true,
    );
    const heapDeltaKnown = process.memoryUsage().heapUsed - heapBeforeKnown;
    assert.equal(knownRes.status, 201);
    assert.ok(
      heapDeltaKnown < 48 * 1024 * 1024,
      `Expected bounded heap growth, got ${Math.round(heapDeltaKnown / (1024 * 1024))} MiB`,
    );
    const knownDownload = await downloadSha256(server.origin, "/dav/large-known.bin", auth);
    assert.equal(knownDownload.status, 200);
    assert.equal(knownDownload.size, OVER_64_MIB);
    assert.equal(knownDownload.sha256, knownRes.sha256);
    await waitForEmptyTemp(tempDir);

    // 2) Unknown-length (chunked) > 64 MiB streaming upload + checksum + Range read.
    const heapBeforeUnknown = process.memoryUsage().heapUsed;
    const unknownRes = await streamUpload(
      server.origin,
      "/dav/large-unknown.bin",
      OVER_64_MIB,
      auth,
      false,
    );
    const heapDeltaUnknown = process.memoryUsage().heapUsed - heapBeforeUnknown;
    assert.equal(unknownRes.status, 201);
    assert.ok(
      heapDeltaUnknown < 48 * 1024 * 1024,
      `Expected bounded heap growth, got ${Math.round(heapDeltaUnknown / (1024 * 1024))} MiB`,
    );
    const unknownDownload = await downloadSha256(server.origin, "/dav/large-unknown.bin", auth);
    assert.equal(unknownDownload.status, 200);
    assert.equal(unknownDownload.size, OVER_64_MIB);
    assert.equal(unknownDownload.sha256, unknownRes.sha256);

    const rangeStart = 64 * 1024 * 1024 - 16;
    const rangeEnd = 64 * 1024 * 1024 + 47;
    const rangeRes = await httpsRequest(server.origin, "GET", "/dav/large-unknown.bin", {
      headers: { Authorization: auth, Range: `bytes=${rangeStart}-${rangeEnd}` },
    });
    assert.equal(rangeRes.status, 206);
    const expectedRange = Buffer.concat([
      makePatternChunk(CHUNK_SIZE, 63).subarray(CHUNK_SIZE - 16),
      makePatternChunk(CHUNK_SIZE, 64).subarray(0, 48),
    ]);
    assert.deepEqual(rangeRes.body, expectedRange);
    await waitForEmptyTemp(tempDir);

    // 3) Remove big files to keep following quota tests crisp.
    assert.equal(
      (
        await httpsRequest(server.origin, "DELETE", "/dav/large-known.bin", {
          headers: { Authorization: auth },
        })
      ).status,
      204,
    );
    assert.equal(
      (
        await httpsRequest(server.origin, "DELETE", "/dav/large-unknown.bin", {
          headers: { Authorization: auth },
        })
      ).status,
      204,
    );

    // Seed protected file for abort / quota / ENOSPC / concurrency checks.
    const seed = await httpsRequest(server.origin, "PUT", "/dav/protected.bin", {
      headers: { Authorization: auth },
      body: "previous-version",
    });
    assert.equal(seed.status, 201);
    const seedEtag = String(seed.headers.etag);

    // 4) Client mid-stream abort leaves old file intact and cleans temp files.
    for (const known of [true, false]) {
      await new Promise<void>((resolve) => {
        const req = https.request(
          new URL("/dav/protected.bin", server.origin).href,
          {
            method: "PUT",
            rejectUnauthorized: false,
            headers: {
              Authorization: auth,
              ...(known ? { "Content-Length": String(8 * 1024 * 1024) } : {}),
            },
          },
          () => resolve(),
        );
        req.on("error", () => resolve());
        req.write(Buffer.alloc(2 * 1024 * 1024, 0x41));
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 30);
      });
      await waitForEmptyTemp(tempDir);
      const intact = await httpsRequest(server.origin, "GET", "/dav/protected.bin", {
        headers: { Authorization: auth },
      });
      assert.equal(intact.status, 200);
      assert.equal(String(intact.headers.etag), seedEtag);
      assert.equal(intact.body.toString("utf8"), "previous-version");
    }

    // 5) Unknown-length upload exceeding quota returns 507 and leaves no temp file.
    const quotaRes = await httpsRequest(
      server.origin,
      "PATCH",
      `/api/v1/admin/users/${adminId}/quota`,
      {
        headers: { Cookie: cookieHeader },
        json: { quotaBytes: 1024 * 1024 },
      },
    );
    assert.equal(quotaRes.status, 200);
    const overQuota = await streamUpload(
      server.origin,
      "/dav/protected.bin",
      4 * 1024 * 1024,
      auth,
      false,
    );
    assert.equal(overQuota.status, 507);
    await waitForEmptyTemp(tempDir);
    const afterQuota = await httpsRequest(server.origin, "GET", "/dav/protected.bin", {
      headers: { Authorization: auth },
    });
    assert.equal(afterQuota.body.toString("utf8"), "previous-version");
    assert.equal(
      (
        await httpsRequest(server.origin, "PATCH", `/api/v1/admin/users/${adminId}/quota`, {
          headers: { Cookie: cookieHeader },
          json: { quotaBytes: null },
        })
      ).status,
      200,
    );

    // 6) ENOSPC disk full maps to 507, preserves previous version, and cleans temp files.
    simulateDiskFull = true;
    diskWrittenForFault = 0;
    const diskFull = await streamUpload(
      server.origin,
      "/dav/protected.bin",
      2 * 1024 * 1024,
      auth,
      false,
    );
    simulateDiskFull = false;
    assert.equal(diskFull.status, 507);
    assert.match(diskFull.body, /Insufficient storage/);
    await waitForEmptyTemp(tempDir);
    const afterDiskFull = await httpsRequest(server.origin, "GET", "/dav/protected.bin", {
      headers: { Authorization: auth },
    });
    assert.equal(afterDiskFull.body.toString("utf8"), "previous-version");

    // 7) Concurrent overwrites keep one winner with complete bytes and no leaked temp files.
    const [r1, r2] = await Promise.all([
      streamUpload(server.origin, "/dav/protected.bin", 2 * 1024 * 1024, auth, true, {
        "If-Match": seedEtag,
      }),
      streamUpload(server.origin, "/dav/protected.bin", 3 * 1024 * 1024, auth, false, {
        "If-Match": seedEtag,
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [204, 412]);
    const winner =
      r1.status === 204
        ? { size: 2 * 1024 * 1024, sha256: r1.sha256 }
        : { size: 3 * 1024 * 1024, sha256: r2.sha256 };
    const verified = await downloadSha256(server.origin, "/dav/protected.bin", auth);
    assert.equal(verified.status, 200);
    assert.equal(verified.size, winner.size);
    assert.equal(verified.sha256, winner.sha256);
    await waitForEmptyTemp(tempDir);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("cancels the upload source and preserves the disk error when the sink fails", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() {
      cancelled = true;
      throw new Error("cancel failed");
    },
  });
  const error = new Error("disk full");
  await assert.rejects(
    pipeUploadStream(body, () => {
      throw error;
    }),
    (e) => e === error,
  );
  assert.ok(cancelled);
  assert.equal(body.locked, false);
});
