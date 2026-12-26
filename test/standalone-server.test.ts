import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createStandaloneServer, msUntilNextUtcHour } from "../src/standalone/server.ts";
import { openSqliteDatabase } from "../src/storage/sqlite.ts";

const PASSWORD = "standalone-server-password";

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

function request(
  origin: string,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: string | Buffer;
    json?: object;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  const url = new URL(path, origin);
  const client = url.protocol === "https:" ? https : http;
  const payload =
    options.json !== undefined
      ? Buffer.from(JSON.stringify(options.json))
      : options.body !== undefined
        ? Buffer.from(options.body)
        : undefined;
  return new Promise((resolveReq, reject) => {
    const req = client.request(
      {
        hostname: url.hostname,
        port: url.port,
        path,
        method,
        ...(url.protocol === "https:" ? { rejectUnauthorized: false } : {}),
        headers: {
          Host: url.host,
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
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

it("serves SPA and worker-first API/DAV, isolates private storage, persists across restarts, and GCs shared copies safely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-standalone-server-"));
  const tls = await generateTls(dir);
  const staticDir = join(dir, "static");
  const dbPath = join(dir, "db-volume", "davora.sqlite");
  const filesDir = join(dir, "files-volume");
  const tempDir = join(dir, "temp-volume");

  let server: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  try {
    await cp(resolve("web/dist"), staticDir, { recursive: true });
    // Refuse to boot when private storage overlaps the static asset directory.
    await assert.rejects(
      () =>
        createStandaloneServer({
          port: 0,
          dbPath: join(staticDir, "db.sqlite"),
          filesDir: join(staticDir, "files"),
          staticDir,
          maintenanceSchedule: false,
        }),
      /must not overlap/,
    );

    server = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      filesDir,
      tempDir,
      staticDir,
      tls,
      maintenanceSchedule: false,
    });

    // Drop a symlink inside staticDir pointing at the SQLite file to verify rejection.
    await symlink(dbPath, join(staticDir, "leaked.sqlite"));
    await writeFile(join(filesDir, "private-probe.txt"), "private-data");
    await symlink(join(filesDir, "private-probe.txt"), join(staticDir, "leaked-file.txt"));

    // Static assets, SPA fallback, and worker-first route precedence.
    for (const spaPath of ["/", "/files", "/users", "/system"]) {
      const page = await request(server.origin, "GET", spaPath, {
        headers: { Accept: "text/html" },
      });
      assert.equal(page.status, 200, spaPath);
      assert.match(String(page.headers["content-type"]), /text\/html/);
      assert.match(page.text, /id="root"/);
    }
    await writeFile(join(staticDir, ".env"), "private");
    assert.equal((await request(server.origin, "GET", "/%2eenv")).status, 404);
    const pdfWorker = await request(server.origin, "GET", "/pdfjs/pdf.worker.min.mjs");
    assert.equal(pdfWorker.status, 200);
    assert.match(String(pdfWorker.headers["content-type"]), /javascript/);
    assert.equal((await request(server.origin, "GET", "/ping")).text, "pong");
    const unknownApi = await request(server.origin, "GET", "/api/v1/does-not-exist", {
      headers: { Accept: "text/html" },
    });
    assert.ok([401, 404].includes(unknownApi.status));
    assert.doesNotMatch(String(unknownApi.headers["content-type"]), /text\/html/);
    assert.equal(
      (await request(server.origin, "GET", "/dav/missing", { headers: { Accept: "text/html" } }))
        .status,
      401,
    );

    // Traversal and symlinks inside staticDir must never leak private storage.
    for (const badPath of [
      "/../db-volume/davora.sqlite",
      "/%2e%2e/files-volume/private-probe.txt",
      "/leaked.sqlite",
      "/leaked-file.txt",
    ]) {
      const res = await request(server.origin, "GET", badPath);
      assert.ok(!res.text.includes("private-data"), badPath);
      assert.ok(!res.text.includes("SQLite format 3"), badPath);
      if (badPath.startsWith("/leaked")) {
        // Symlinked asset must not return the target file's bytes.
        assert.doesNotMatch(String(res.headers["content-type"]), /sqlite|octet-stream/);
      } else {
        assert.equal(res.status, 404, badPath);
      }
    }

    // Initialize admin, create user, directory grant, DAV credential, and shared COPY.
    const setupRes = await request(server.origin, "POST", "/api/v1/setup", {
      json: { username: "admin", password: PASSWORD },
    });
    assert.equal(setupRes.status, 201);
    const adminCookie = (setupRes.headers["set-cookie"] as string[])[0].split(";")[0];

    const userRes = await request(server.origin, "POST", "/api/v1/admin/users", {
      headers: { Cookie: adminCookie },
      json: { username: "alice", password: PASSWORD },
    });
    assert.equal(userRes.status, 201);
    const aliceId = JSON.parse(userRes.text).user.id as string;

    const aliceLogin = await request(server.origin, "POST", "/api/v1/auth/login", {
      json: { username: "alice", password: PASSWORD },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = (aliceLogin.headers["set-cookie"] as string[])[0].split(";")[0];

    const roots = JSON.parse(
      (
        await request(server.origin, "GET", "/api/v1/resources", {
          headers: { Cookie: aliceCookie },
        })
      ).text,
    ).items as { id: string }[];
    const mkDir = await request(server.origin, "POST", "/api/v1/resources", {
      headers: { Cookie: aliceCookie },
      json: { parentId: roots[0].id, name: "Shared" },
    });
    assert.equal(mkDir.status, 201);
    const sharedDir = JSON.parse(
      (
        await request(server.origin, "GET", `/api/v1/resources?parentId=${roots[0].id}`, {
          headers: { Cookie: aliceCookie },
        })
      ).text,
    ).items[0] as { id: string };

    // Grant Shared directory read access to a second user.
    const bobRes = await request(server.origin, "POST", "/api/v1/admin/users", {
      headers: { Cookie: adminCookie },
      json: { username: "bob", password: PASSWORD },
    });
    assert.equal(bobRes.status, 201);
    const bobId = JSON.parse(bobRes.text).user.id as string;
    assert.equal(
      (
        await request(server.origin, "POST", `/api/v1/admin/users/${bobId}/grants`, {
          headers: { Cookie: adminCookie },
          json: { resourceId: sharedDir.id, permission: "read" },
        })
      ).status,
      201,
    );

    const credRes = await request(server.origin, "POST", "/api/v1/credentials", {
      headers: { Cookie: aliceCookie },
      json: { label: "laptop", scope: "/", permission: "write" },
    });
    assert.equal(credRes.status, 201);
    const aliceSecret = JSON.parse(credRes.text).credential.secret as string;
    const aliceAuth = "Basic " + Buffer.from(`alice:${aliceSecret}`).toString("base64");

    assert.equal(
      (
        await request(server.origin, "PUT", "/dav/Shared/doc.txt", {
          headers: { Authorization: aliceAuth },
          body: "persisted-shared-content",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await request(server.origin, "COPY", "/dav/Shared/doc.txt", {
          headers: { Authorization: aliceAuth, Destination: "/dav/Shared/copy.txt" },
        })
      ).status,
      201,
    );
    const statusOk = await request(server.origin, "GET", "/api/v1/admin/system/status", {
      headers: { Cookie: adminCookie },
    });
    assert.equal(statusOk.status, 200);
    assert.equal(JSON.parse(statusOk.text).status, "ok");

    const audit = await request(server.origin, "GET", "/api/v1/admin/audit", {
      headers: { Cookie: adminCookie },
    });
    assert.equal(audit.status, 200);
    const events = JSON.parse(audit.text).events as { kind: string }[];
    for (const kind of [
      "instance.initialized",
      "user.created",
      "auth.login",
      "credential.created",
    ]) {
      assert.ok(
        events.some((event) => event.kind === kind),
        kind,
      );
    }
    assert.ok(!audit.text.includes(aliceSecret) && !audit.text.includes(PASSWORD));

    // Inspect underlying shared immutable object key before restart.
    const inspectDb = openSqliteDatabase(dbPath);
    const objectKey = await inspectDb
      .prepare("SELECT object_key FROM dav_resources WHERE user_id=? AND path='/Shared/doc.txt'")
      .bind(aliceId)
      .first<string>("object_key");
    inspectDb.close();
    assert.ok(objectKey);
    const diskObjectPath = join(filesDir, objectKey);
    assert.equal(await readFile(diskObjectPath, "utf8"), "persisted-shared-content");

    // Graceful stop and restart against the same mounted volumes.
    await server.close();
    server = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      filesDir,
      tempDir,
      staticDir,
      tls,
      maintenanceSchedule: false,
    });

    const bobLogin = await request(server.origin, "POST", "/api/v1/auth/login", {
      json: { username: "bob", password: PASSWORD },
    });
    assert.equal(bobLogin.status, 200);
    const bobCookie = (bobLogin.headers["set-cookie"] as string[])[0].split(";")[0];
    const bobRoots = JSON.parse(
      (await request(server.origin, "GET", "/api/v1/resources", { headers: { Cookie: bobCookie } }))
        .text,
    ).items as { id: string }[];
    const bobItems = JSON.parse(
      (
        await request(server.origin, "GET", `/api/v1/resources?parentId=${bobRoots[0].id}`, {
          headers: { Cookie: bobCookie },
        })
      ).text,
    ).items as { id: string; name: string }[];
    assert.ok(bobItems.some((item) => item.name === "doc.txt"));
    assert.equal(
      (
        await request(server.origin, "GET", "/dav/Shared/doc.txt", {
          headers: { Authorization: aliceAuth },
        })
      ).text,
      "persisted-shared-content",
    );

    // Delete one shared copy and run maintenance repeatedly: referenced object must survive.
    assert.equal(
      (
        await request(server.origin, "DELETE", "/dav/Shared/doc.txt", {
          headers: { Authorization: aliceAuth },
        })
      ).status,
      204,
    );
    const t1 = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const t2 = t1 + 2 * 24 * 60 * 60 * 1000;
    assert.equal((await server.runMaintenance(t1)).collected, 0);
    assert.equal((await server.runMaintenance(t2)).collected, 0);
    assert.equal(
      (
        await request(server.origin, "GET", "/dav/Shared/copy.txt", {
          headers: { Authorization: aliceAuth },
        })
      ).text,
      "persisted-shared-content",
    );

    // Delete the final copy, pass both 24h observation windows, and verify disk GC.
    assert.equal(
      (
        await request(server.origin, "DELETE", "/dav/Shared/copy.txt", {
          headers: { Authorization: aliceAuth },
        })
      ).status,
      204,
    );
    await server.runMaintenance(t2 + 1000);
    assert.equal(await readFile(diskObjectPath, "utf8"), "persisted-shared-content");
    const collected = await server.runMaintenance(t2 + 2 * 24 * 60 * 60 * 1000);
    assert.equal(collected.collected, 1);
    await assert.rejects(() => readFile(diskObjectPath), { code: "ENOENT" });
    // Repeating maintenance is idempotent.
    assert.equal((await server.runMaintenance(t2 + 3 * 24 * 60 * 60 * 1000)).collected, 0);
    assert.deepEqual(await readdir(tempDir), []);
    await server.close();
    server = undefined;
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("enforces trustProxy boundary and computes next 03:00 UTC maintenance delay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-standalone-proxy-"));
  const untrusted = await createStandaloneServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "u.sqlite"),
    filesDir: join(dir, "u-files"),
    staticDir: null,
    trustProxy: false,
    maintenanceSchedule: false,
  });
  const trusted = await createStandaloneServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "t.sqlite"),
    filesDir: join(dir, "t-files"),
    staticDir: null,
    trustProxy: true,
    maintenanceSchedule: false,
  });
  try {
    // Forged X-Forwarded-Proto must be ignored when trustProxy is disabled.
    const rejected = await request(untrusted.origin, "GET", "/api/v1/setup/status", {
      headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "nas.example.test" },
    });
    assert.equal(rejected.status, 400);

    // Trusted proxy headers rebuild the HTTPS origin for boundary checks.
    const allowed = await request(trusted.origin, "GET", "/api/v1/setup/status", {
      headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "nas.example.test" },
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(JSON.parse(allowed.text), { initialized: false });

    const crossOrigin = await request(trusted.origin, "POST", "/api/v1/setup", {
      headers: {
        Origin: "https://evil.test",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "nas.example.test",
      },
      json: { username: "admin", password: PASSWORD },
    });
    assert.equal(crossOrigin.status, 403);

    const sameOrigin = await request(trusted.origin, "POST", "/api/v1/setup", {
      headers: {
        Origin: "https://nas.example.test",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "nas.example.test",
      },
      json: { username: "admin", password: PASSWORD },
    });
    assert.equal(sameOrigin.status, 201);

    const beforeThree = Date.UTC(2026, 11, 26, 2, 0, 0);
    assert.equal(msUntilNextUtcHour(3, beforeThree), 60 * 60 * 1000);
    const afterThree = Date.UTC(2026, 11, 26, 4, 0, 0);
    assert.equal(msUntilNextUtcHour(3, afterThree), 23 * 60 * 60 * 1000);
  } finally {
    await untrusted.close();
    await trusted.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("allows active long uploads, detaches rejected bodies and closes SQLite on startup failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "davora-startup-"));
  let server: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const staticDir = join(dir, "web", "dist");
  const options = {
    port: 0,
    filesDir: join(dir, "files"),
    staticDir,
    dbPath: join(dir, "davora.sqlite"),
  };
  await assert.rejects(
    createStandaloneServer({ ...options, dbPath: join(staticDir, "private.sqlite") }),
    /must not overlap/,
  );
  await mkdir(staticDir, { recursive: true });
  const create = t.mock.method(http, "createServer");
  server = await createStandaloneServer(options);
  const origin = server.origin;
  const native = create.mock.calls[0].result!;
  assert.equal(native.requestTimeout, 0);
  assert.equal(native.timeout, 300_000);
  assert.ok(native.headersTimeout > 0);

  const dbPath = join(dir, "failed.sqlite");
  await assert.rejects(
    createStandaloneServer({ ...options, dbPath, port: server.port, filesDir: join(dir, "other") }),
    { code: "EADDRINUSE" },
  );
  await assert.rejects(readFile(dbPath + "-wal"), { code: "ENOENT" });
  await assert.rejects(
    createStandaloneServer({
      ...options,
      dbPath,
      tls: { cert: "invalid", key: "invalid" },
      filesDir: join(dir, "other"),
    }),
  );
  await assert.rejects(readFile(dbPath + "-wal"), { code: "ENOENT" });

  // Fail before the pipeline takes ownership of the open static file.
  await writeFile(join(staticDir, "large.bin"), Buffer.alloc(256 * 1024));
  const cancel = t.mock.method(ReadableStream.prototype, "cancel");
  native.prependOnceListener("request", (_req: http.IncomingMessage, res: http.ServerResponse) => {
    t.mock.method(
      res,
      "setHeader",
      () => {
        throw new Error("header failure");
      },
      { times: 1 },
    );
  });
  const rejected = await request(origin, "GET", "/large.bin");
  assert.equal(rejected.status, 503);
  assert.equal(cancel.mock.callCount(), 1);
  cancel.mock.restore();

  // Hold the body until the server sends the rejection, then exercise the drain.
  let incoming: http.IncomingMessage | undefined;
  native.prependOnceListener("request", (req: http.IncomingMessage) => {
    incoming = req;
  });
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      origin + "/dav/denied",
      { method: "PUT", headers: { "Content-Length": 1048576 } },
      (res) => {
        res.resume();
        if (!incoming || res.statusCode !== 400)
          return reject(new Error("expected HTTPS rejection"));
        incoming.once("end", resolve);
        incoming.once("close", () => {
          if (!incoming?.complete) reject(new Error("drain stalled"));
        });
        req.end(Buffer.alloc(1048576));
      },
    );
    req.on("error", reject);
    req.flushHeaders();
  });
});
