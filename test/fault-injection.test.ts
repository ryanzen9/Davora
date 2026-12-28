import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createStandaloneServer, type StandaloneServerOptions } from "../src/standalone/server.ts";

const PASSWORD = "fault-injection-password-2026";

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

type Response = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
  json: () => unknown;
};

function call(
  origin: string,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: Buffer | string;
    json?: unknown;
    basic?: string;
  } = {},
): Promise<Response> {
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
          ...(options.basic
            ? { Authorization: "Basic " + Buffer.from(options.basic).toString("base64") }
            : {}),
          ...(options.headers ? options.headers : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          const text = body.toString("utf8");
          let parsed: unknown = undefined;
          if ((res.headers["content-type"] ?? "").includes("application/json") && text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            text,
            json: () => parsed,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

const cookie = (response: Response) =>
  (response.headers["set-cookie"] as string[])[0]!.split(";")[0]!;

it("fault injection preserves committed files and authorization isolation across restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-fault-"));
  const tls = await generateTls(root);
  const dbPath = join(root, "database", "davora.sqlite");
  const filesDir = join(root, "files");
  const tempDir = join(root, "tmp");
  const writeState = { fail: false };
  async function writeChunkHook(
    handle: Awaited<ReturnType<typeof import("node:fs/promises").open>>,
    chunk: Uint8Array,
  ) {
    if (writeState.fail) {
      const error = new Error("No space left on device") as NodeJS.ErrnoException;
      error.code = "ENOSPC";
      throw error;
    }
    let offset = 0;
    while (offset < chunk.byteLength) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
      if (bytesWritten <= 0) throw new Error("Short write");
      offset += bytesWritten;
    }
  }
  const options: StandaloneServerOptions = {
    host: "127.0.0.1",
    port: 0,
    dbPath,
    filesDir,
    tempDir,
    staticDir: null,
    tls,
    maintenanceSchedule: false,
    writeChunkHook,
  };
  let server = await createStandaloneServer(options);
  try {
    const setup = await call(server.origin, "POST", "/api/v1/setup", {
      json: { username: "admin", password: PASSWORD },
    });
    assert.equal(setup.status, 201, setup.text);
    const admin = cookie(setup);
    const alice = await call(server.origin, "POST", "/api/v1/admin/users", {
      headers: { Cookie: admin },
      json: { username: "alice", password: PASSWORD },
    });
    assert.equal(alice.status, 201, alice.text);
    const bob = await call(server.origin, "POST", "/api/v1/admin/users", {
      headers: { Cookie: admin },
      json: { username: "bob", password: PASSWORD },
    });
    assert.equal(bob.status, 201, bob.text);
    const aliceSession = cookie(
      await call(server.origin, "POST", "/api/v1/auth/login", {
        json: { username: "alice", password: PASSWORD },
      }),
    );
    const bobSession = cookie(
      await call(server.origin, "POST", "/api/v1/auth/login", {
        json: { username: "bob", password: PASSWORD },
      }),
    );
    const aliceCredential = await call(server.origin, "POST", "/api/v1/credentials", {
      headers: { Cookie: aliceSession },
      json: { label: "alice-device", scope: "/", permission: "write" },
    });
    assert.equal(aliceCredential.status, 201, aliceCredential.text);
    const aliceSecret = (aliceCredential.json() as { credential: { secret: string } }).credential
      .secret;
    const aliceAuth = `alice:${aliceSecret}`;
    const seed = await call(server.origin, "PUT", "/dav/protected.bin", {
      basic: aliceAuth,
      body: "previous-version",
    });
    assert.equal(seed.status, 201, seed.text);
    const aliceRoot = (
      (
        await call(server.origin, "GET", "/api/v1/resources", {
          headers: { Cookie: aliceSession },
        })
      ).json() as { items: { id: string }[] }
    ).items[0]!;
    const protectedResource = (
      (
        await call(server.origin, "GET", `/api/v1/resources?parentId=${aliceRoot.id}`, {
          headers: { Cookie: aliceSession },
        })
      ).json() as { items: { id: string; name: string }[] }
    ).items.find((item) => item.name === "protected.bin")!;

    // DAV lock blocks unconditional writes; unlock restores writes.
    const lock = await call(server.origin, "LOCK", "/dav/protected.bin", {
      basic: aliceAuth,
      headers: {
        "Content-Type": "application/xml",
        Depth: "0",
        Timeout: "Second-300",
      },
      body: '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>urn:fault:finder</D:href></D:owner></D:lockinfo>',
    });
    assert.equal(lock.status, 200, lock.text);
    const token = String(lock.headers["lock-token"]);
    assert.equal(
      (
        await call(server.origin, "PUT", "/dav/protected.bin", {
          basic: aliceAuth,
          body: "blocked",
        })
      ).status,
      423,
    );
    assert.equal(
      (
        await call(server.origin, "UNLOCK", "/dav/protected.bin", {
          basic: aliceAuth,
          headers: { "Lock-Token": token },
        })
      ).status,
      204,
    );

    // Concurrent conditional overwrites keep one complete winner and one 412.
    const beforeConflict = await call(server.origin, "GET", "/dav/protected.bin", {
      basic: aliceAuth,
    });
    const etag = String(beforeConflict.headers.etag);
    const [first, second] = await Promise.all([
      call(server.origin, "PUT", "/dav/protected.bin", {
        basic: aliceAuth,
        body: "winner-one",
        headers: { "If-Match": etag },
      }),
      call(server.origin, "PUT", "/dav/protected.bin", {
        basic: aliceAuth,
        body: "winner-two-longer",
        headers: { "If-Match": etag },
      }),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [204, 412]);
    const winner = first.status === 204 ? "winner-one" : "winner-two-longer";
    const afterConflict = await call(server.origin, "GET", "/dav/protected.bin", {
      basic: aliceAuth,
    });
    assert.equal(afterConflict.text, winner);

    // Aborted streaming upload preserves the committed version and cleans temp files.
    await new Promise<void>((resolve) => {
      const req = https.request(server.origin + "/dav/protected.bin", {
        method: "PUT",
        rejectUnauthorized: false,
        headers: {
          Authorization: "Basic " + Buffer.from(aliceAuth).toString("base64"),
          "Content-Length": String(2 * 1024 * 1024),
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => resolve());
      req.write(Buffer.alloc(256 * 1024, 0x41));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 30);
    });
    await delay(150);
    const afterAbort = await call(server.origin, "GET", "/dav/protected.bin", {
      basic: aliceAuth,
    });
    assert.equal(afterAbort.headers.etag, afterConflict.headers.etag);
    assert.equal(afterAbort.text, winner);

    // Simulated ENOSPC maps to 507 and preserves the committed version.
    writeState.fail = true;
    const diskFailure = await call(server.origin, "PUT", "/dav/protected.bin", {
      basic: aliceAuth,
      body: Buffer.alloc(512 * 1024, 0x42),
    });
    writeState.fail = false;
    assert.equal(diskFailure.status, 507, diskFailure.text);
    const afterDisk = await call(server.origin, "GET", "/dav/protected.bin", {
      basic: aliceAuth,
    });
    assert.equal(afterDisk.headers.etag, afterConflict.headers.etag);
    assert.equal(afterDisk.text, winner);

    // Logical quota rejects new bytes with 507 without changing existing content.
    const aliceId = (alice.json() as { user: { id: string } }).user.id;
    assert.equal(
      (
        await call(server.origin, "PATCH", `/api/v1/admin/users/${aliceId}/quota`, {
          headers: { Cookie: admin },
          json: { quotaBytes: winner.length },
        })
      ).status,
      200,
    );
    const overQuota = await call(server.origin, "PUT", "/dav/over.txt", {
      basic: aliceAuth,
      body: "x",
    });
    assert.equal(overQuota.status, 507, overQuota.text);
    assert.equal(
      (
        await call(server.origin, "PATCH", `/api/v1/admin/users/${aliceId}/quota`, {
          headers: { Cookie: admin },
          json: { quotaBytes: null },
        })
      ).status,
      200,
    );

    // Another user cannot read the resource before or after restart.
    assert.equal(
      (
        await call(server.origin, "GET", `/api/v1/resources/${protectedResource.id}`, {
          headers: { Cookie: bobSession },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call(server.origin, "GET", `/api/v1/resources/${protectedResource.id}/content`, {
          headers: { Cookie: bobSession },
        })
      ).status,
      404,
    );
    const bobCategories = await call(server.origin, "GET", "/api/v1/resources/categories", {
      headers: { Cookie: bobSession },
    });
    assert.equal((bobCategories.json() as { counts: Record<string, number> }).counts.other, 0);

    // Restart the server on the same volumes: committed bytes, ETag and isolation survive.
    await server.close();
    server = await createStandaloneServer(options);
    const restartedAlice = cookie(
      await call(server.origin, "POST", "/api/v1/auth/login", {
        json: { username: "alice", password: PASSWORD },
      }),
    );
    const restartedBob = cookie(
      await call(server.origin, "POST", "/api/v1/auth/login", {
        json: { username: "bob", password: PASSWORD },
      }),
    );
    const persisted = await call(server.origin, "GET", "/dav/protected.bin", {
      basic: aliceAuth,
    });
    assert.equal(persisted.status, 200);
    assert.equal(persisted.text, winner);
    assert.equal(persisted.headers.etag, afterConflict.headers.etag);
    assert.equal(
      (
        await call(server.origin, "GET", `/api/v1/resources/${protectedResource.id}/content`, {
          headers: { Cookie: restartedAlice },
        })
      ).text,
      winner,
    );
    assert.equal(
      (
        await call(server.origin, "GET", `/api/v1/resources/${protectedResource.id}`, {
          headers: { Cookie: restartedBob },
        })
      ).status,
      404,
    );
    const tempEntries = await readdir(tempDir);
    assert.ok(
      tempEntries.every((entry) => !entry.startsWith(".upload-")),
      `stale temp files after restart: ${tempEntries.join(",")}`,
    );
  } finally {
    await server.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
