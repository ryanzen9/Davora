import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createStandaloneServer } from "../src/standalone/server.ts";
import { Sha256, sha256Hex } from "../src/migration/sha256.ts";
import { createTestEnv } from "./env.ts";
import { applyMigrations } from "./migrations.ts";
import { app } from "../src/index.ts";
import { inspectArchive } from "../scripts/migrate/lib.ts";
import {
  validateMetadataDocument,
  type ArchiveManifest,
  type MetadataDocument,
} from "../src/migration/format.ts";

const PASSWORD = "migration-test-password-2026";
const OTHER_PASSWORD = "target-admin-password-2026";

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

type HttpResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
  json: () => unknown;
};

function httpsRequest(
  origin: string,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: Buffer | string | Uint8Array;
    json?: unknown;
  } = {},
): Promise<HttpResponse> {
  const url = new URL(path, origin);
  const payload =
    options.json !== undefined
      ? Buffer.from(JSON.stringify(options.json))
      : options.body !== undefined
        ? Buffer.from(options.body as Uint8Array)
        : undefined;
  return new Promise((resolveReq, reject) => {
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
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          const text = body.toString("utf8");
          let parsed: unknown = undefined;
          const type = res.headers["content-type"] ?? "";
          if (typeof type === "string" && type.includes("application/json") && text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
          }
          resolveReq({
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

function cookieOf(response: HttpResponse): string {
  const header = response.headers["set-cookie"];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list[0]!.split(";")[0]!;
}

function basic(username: string, secret: string): string {
  return "Basic " + Buffer.from(username + ":" + secret).toString("base64");
}

async function runCli(
  args: string[],
  password?: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["scripts/migrate.ts", ...args], {
    cwd: resolve("."),
    env: {
      ...process.env,
      ...(password ? { DAVORA_MIGRATE_PASSWORD: password } : {}),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const code = await new Promise<number>((resolveExit) => {
    child.on("exit", (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)));
    child.on("error", () => resolveExit(1));
  });
  return { code, stdout, stderr };
}

async function setupAdmin(origin: string, username = "admin", password = PASSWORD) {
  const response = await httpsRequest(origin, "POST", "/api/v1/setup", {
    json: { username, password },
  });
  assert.equal(response.status, 201, response.text);
  return {
    cookie: cookieOf(response),
    user: (response.json() as { user: { id: string; username: string } }).user,
  };
}

async function createUser(origin: string, adminCookie: string, username: string) {
  const response = await httpsRequest(origin, "POST", "/api/v1/admin/users", {
    headers: { Cookie: adminCookie },
    json: { username, password: PASSWORD },
  });
  assert.equal(response.status, 201, response.text);
  return (response.json() as { user: { id: string; username: string } }).user;
}

async function login(origin: string, username: string, password = PASSWORD) {
  const response = await httpsRequest(origin, "POST", "/api/v1/auth/login", {
    json: { username, password },
  });
  assert.equal(response.status, 200, response.text);
  return cookieOf(response);
}

/**
 * Minimal HTTPS bridge for the in-process Cloudflare Workers app using the
 * Miniflare D1/R2 test bindings. This lets the real CLI talk to D1/R2 over HTTPS.
 */
async function startWorkerHttps(env: Env, tls: { cert: Buffer; key: Buffer }, label: string) {
  let port = 0;
  const server = https.createServer(tls, async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        else headers.set(key, value);
      }
      const url = `https://127.0.0.1:${port}${req.url || "/"}`;
      const init: RequestInit & { duplex?: "half" } = { method, headers };
      if (method !== "GET" && method !== "HEAD") {
        init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
        init.duplex = "half";
      }
      const request = new Request(url, init);
      const response = await app.fetch(request, env);
      const setCookies = response.headers.getSetCookie();
      if (setCookies.length > 0) res.setHeader("Set-Cookie", setCookies);
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        res.setHeader(key, value);
      });
      res.writeHead(response.status);
      if (method === "HEAD" || !response.body) res.end();
      else await pipeline(Readable.fromWeb(response.body as never), res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(503, { "Content-Type": "text/plain" });
      res.end(String(error));
    }
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  port = (server.address() as { port: number }).port;
  return {
    origin: `https://127.0.0.1:${port}`,
    label,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

it("incremental SHA-256 matches Node crypto across chunk boundaries", () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 131073]) {
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 255;
    const expected = createHash("sha256").update(data).digest("hex");
    assert.equal(sha256Hex(data), expected, `size ${size}`);
    const hasher = new Sha256();
    let offset = 0;
    let chunk = 1;
    while (offset < data.byteLength) {
      hasher.update(data.subarray(offset, Math.min(data.byteLength, offset + chunk)));
      offset += chunk;
      chunk = ((chunk * 3 + 1) % 37) + 1;
    }
    assert.equal(hasher.hex(), expected, `chunked size ${size}`);
  }
});

it("migrates a populated Standalone instance to a fresh Standalone target via the CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-migrate-standalone-"));
  const tls = await generateTls(root);
  const archivePath = join(root, "source.davora.tar");
  const backupPath = join(root, "target-backup.davora.tar");
  let source: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  let target: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  try {
    source = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "source", "database", "davora.sqlite"),
      filesDir: join(root, "source", "files"),
      tempDir: join(root, "source", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    target = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "target", "database", "davora.sqlite"),
      filesDir: join(root, "target", "files"),
      tempDir: join(root, "target", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    const origin = source.origin;
    const admin = await setupAdmin(origin);
    const owner = await createUser(origin, admin.cookie, "owner");
    const guest = await createUser(origin, admin.cookie, "guest");
    const ownerCookie = await login(origin, "owner");
    const guestCookie = await login(origin, "guest");
    const ownerRoot = (
      await httpsRequest(origin, "GET", "/api/v1/resources", {
        headers: { Cookie: ownerCookie },
      })
    ).json() as { items: { id: string }[] };
    const rootId = ownerRoot.items[0]!.id;
    assert.equal(
      (
        await httpsRequest(origin, "POST", "/api/v1/resources", {
          headers: { Cookie: ownerCookie },
          json: { parentId: rootId, name: "Docs" },
        })
      ).status,
      201,
    );
    const docs = (
      await httpsRequest(origin, "GET", `/api/v1/resources?parentId=${rootId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json() as { items: { id: string; path: string }[] };
    const docsId = docs.items[0]!.id;
    assert.equal(
      (
        await httpsRequest(
          origin,
          "POST",
          `/api/v1/resources/upload?parentId=${docsId}&name=hello.txt`,
          { headers: { Cookie: ownerCookie }, body: "hello world" },
        )
      ).status,
      201,
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    assert.equal(
      (
        await httpsRequest(
          origin,
          "POST",
          `/api/v1/resources/upload?parentId=${docsId}&name=pixel.png`,
          { headers: { Cookie: ownerCookie }, body: png },
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(
          origin,
          "POST",
          `/api/v1/resources/upload?parentId=${docsId}&name=empty.txt`,
          { headers: { Cookie: ownerCookie }, body: "" },
        )
      ).status,
      201,
    );
    const files = (
      await httpsRequest(origin, "GET", `/api/v1/resources?parentId=${docsId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json() as { items: { id: string; name: string; etag: string; path: string }[] };
    const hello = files.items.find((item) => item.name === "hello.txt")!;
    assert.ok(hello);

    const ownerCredential = (
      await httpsRequest(origin, "POST", "/api/v1/credentials", {
        headers: { Cookie: ownerCookie },
        json: { label: "owner-device", scope: "/", permission: "write" },
      })
    ).json() as { credential: { id: string; secret: string } };
    const ownerSecret = ownerCredential.credential.secret;
    assert.equal(
      (
        await httpsRequest(origin, "PUT", "/dav/from-dav.txt", {
          headers: { Authorization: basic("owner", ownerSecret) },
          body: "from dav",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(origin, "COPY", "/dav/from-dav.txt", {
          headers: {
            Authorization: basic("owner", ownerSecret),
            Destination: origin + "/dav/Docs/copy.txt",
          },
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(origin, "MOVE", "/dav/Docs/copy.txt", {
          headers: {
            Authorization: basic("owner", ownerSecret),
            Destination: origin + "/dav/Docs/moved.txt",
          },
        })
      ).status,
      201,
    );
    // Leave an active DAV lock with owner metadata to verify lock migration.
    const lockResponse = await httpsRequest(origin, "LOCK", "/dav/Docs/hello.txt", {
      headers: {
        Authorization: basic("owner", ownerSecret),
        "Content-Type": "application/xml",
        Depth: "0",
        Timeout: "Second-600",
      },
      body: '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>urn:migration:finder</D:href></D:owner></D:lockinfo>',
    });
    assert.equal(lockResponse.status, 200, lockResponse.text);
    const lockToken = String(lockResponse.headers["lock-token"]);
    assert.ok(lockToken);
    // Revoked credential must stay revoked after migration.
    const revokedCredential = (
      await httpsRequest(origin, "POST", "/api/v1/credentials", {
        headers: { Cookie: ownerCookie },
        json: { label: "old-device", scope: "/", permission: "read" },
      })
    ).json() as { credential: { id: string; secret: string } };
    assert.equal(
      (
        await httpsRequest(
          origin,
          "DELETE",
          `/api/v1/credentials/${revokedCredential.credential.id}`,
          { headers: { Cookie: ownerCookie } },
        )
      ).status,
      204,
    );
    // Admin grants guest read access to Docs; guest mints a grant-bound read credential.
    assert.equal(
      (
        await httpsRequest(origin, "POST", `/api/v1/admin/users/${guest.id}/grants`, {
          headers: { Cookie: admin.cookie },
          json: { resourceId: docsId, permission: "read" },
        })
      ).status,
      201,
    );
    const guestCredentialResponse = await httpsRequest(origin, "POST", "/api/v1/credentials", {
      headers: { Cookie: guestCookie },
      json: { label: "guest-read", resourceId: docsId, permission: "read" },
    });
    assert.equal(guestCredentialResponse.status, 201, guestCredentialResponse.text);
    const guestCredential = (guestCredentialResponse.json() as { credential: { secret: string } })
      .credential;
    assert.equal(
      (
        await httpsRequest(origin, "GET", "/dav/Docs/hello.txt", {
          headers: { Authorization: basic("guest", guestCredential.secret) },
        })
      ).status,
      200,
    );
    // Public share, quota, custom category listing.
    const shareResponse = await httpsRequest(origin, "POST", "/api/v1/admin/public-files", {
      headers: { Cookie: admin.cookie },
      json: { resourceId: hello.id },
    });
    assert.equal(shareResponse.status, 201, shareResponse.text);
    const share = (shareResponse.json() as { publicFile: { id: string; contentUrl: string } })
      .publicFile;
    // A credential scoped to a deleted directory remains dangling/inactive; migration must preserve it.
    assert.equal(
      (
        await httpsRequest(origin, "POST", "/api/v1/resources", {
          headers: { Cookie: ownerCookie },
          json: { parentId: rootId, name: "TemporaryScope" },
        })
      ).status,
      201,
    );
    const tempScope = (
      await httpsRequest(origin, "GET", `/api/v1/resources?parentId=${rootId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json() as { items: { id: string; name: string; etag: string }[] };
    const tempScopeItem = tempScope.items.find((item) => item.name === "TemporaryScope")!;
    assert.equal(
      (
        await httpsRequest(origin, "POST", "/api/v1/credentials", {
          headers: { Cookie: ownerCookie },
          json: { label: "dangling-scope", resourceId: tempScopeItem.id, permission: "read" },
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(origin, "DELETE", `/api/v1/resources/${tempScopeItem.id}`, {
          headers: { Cookie: ownerCookie, "If-Match": tempScopeItem.etag },
        })
      ).status,
      204,
    );
    const usage = await httpsRequest(origin, "GET", "/api/v1/usage", {
      headers: { Cookie: ownerCookie },
    });
    const usedBytes = (usage.json() as { usage: { usedBytes: number } }).usage.usedBytes;
    assert.equal(
      (
        await httpsRequest(origin, "PATCH", `/api/v1/admin/users/${owner.id}/quota`, {
          headers: { Cookie: admin.cookie },
          json: { quotaBytes: usedBytes },
        })
      ).status,
      200,
    );

    const beforeExportChanges = await httpsRequest(
      origin,
      "GET",
      "/api/sync/changes?path=%2F&limit=200",
      { headers: { Authorization: basic("owner", ownerSecret) } },
    );
    assert.equal(beforeExportChanges.status, 200, beforeExportChanges.text);
    const cursorBefore = (beforeExportChanges.json() as { nextCursor: string }).nextCursor;
    assert.ok(cursorBefore);
    const exportResult = await runCli(
      ["export", "--url", origin, "--user", "admin", "--output", archivePath, "--insecure"],
      PASSWORD,
    );
    assert.equal(exportResult.code, 0, exportResult.stderr + exportResult.stdout);
    const verifyResult = await runCli(["verify", "--input", archivePath]);
    assert.equal(verifyResult.code, 0, verifyResult.stderr);
    assert.match(verifyResult.stdout, /OK: archive/);
    const archive = await inspectArchive(archivePath);
    assert.equal(archive.manifest.stats.users, 3);
    assert.equal(archive.manifest.stats.files, 5);
    assert.equal(archive.manifest.stats.totalBytes, 95);
    assert.equal(archive.manifest.objects.length, 4);
    // Export resumed writes on the source and left the source data intact.
    assert.equal(
      (
        await httpsRequest(origin, "PATCH", `/api/v1/admin/users/${owner.id}/quota`, {
          headers: { Cookie: admin.cookie },
          json: { quotaBytes: null },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await httpsRequest(origin, "PUT", "/dav/after-export.txt", {
          headers: { Authorization: basic("owner", ownerSecret) },
          body: "after export",
        })
      ).status,
      201,
    );

    // Target starts as a freshly initialized (empty scaffold) instance.
    await setupAdmin(target.origin, "admin", OTHER_PASSWORD);
    const importResult = await runCli(
      [
        "import",
        "--url",
        target.origin,
        "--user",
        "admin",
        "--input",
        archivePath,
        "--backup",
        backupPath,
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.equal(importResult.code, 0, importResult.stderr + importResult.stdout);
    assert.ok((await stat(backupPath)).size > 0);
    const backupVerify = await runCli(["verify", "--input", backupPath]);
    assert.equal(backupVerify.code, 0, backupVerify.stderr);

    // Target admin was replaced by source users, sessions invalidated, passwords preserved.
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/auth/login", {
          json: { username: "admin", password: OTHER_PASSWORD },
        })
      ).status,
      401,
    );
    const targetAdminCookie = await login(target.origin, "admin", PASSWORD);
    assert.equal(
      (
        await httpsRequest(target.origin, "GET", "/api/v1/admin/users", {
          headers: { Cookie: targetAdminCookie },
        })
      ).status,
      200,
    );
    const targetOwnerCookie = await login(target.origin, "owner");
    const targetCredentials = await httpsRequest(target.origin, "GET", "/api/v1/credentials", {
      headers: { Cookie: targetOwnerCookie },
    });
    assert.ok(
      (
        targetCredentials.json() as { credentials: { label: string; active: number }[] }
      ).credentials.some(
        (credential) => credential.label === "dangling-scope" && !credential.active,
      ),
      "dangling credential scope stays inactive after migration",
    );
    const targetRoots = (
      await httpsRequest(target.origin, "GET", "/api/v1/resources", {
        headers: { Cookie: targetOwnerCookie },
      })
    ).json() as { items: { id: string }[] };
    assert.equal(targetRoots.items[0]!.id, rootId);
    const targetDocs = (
      await httpsRequest(target.origin, "GET", `/api/v1/resources?parentId=${rootId}`, {
        headers: { Cookie: targetOwnerCookie },
      })
    ).json() as { items: { id: string; name: string; path: string }[] };
    assert.equal(targetDocs.items.find((i) => i.name === "Docs")!.id, docsId);
    // Stable resource ID and bytes.
    const targetHello = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/resources/${hello.id}/content`,
      { headers: { Cookie: targetOwnerCookie } },
    );
    assert.equal(targetHello.status, 200);
    assert.equal(targetHello.text, "hello world");
    const targetPng = (
      await httpsRequest(target.origin, "GET", `/api/v1/resources?parentId=${docsId}`, {
        headers: { Cookie: targetOwnerCookie },
      })
    ).json() as { items: { id: string; name: string; etag: string }[] };
    assert.equal(
      targetPng.items.find((i) => i.name === "pixel.png")!.id,
      files.items.find((i) => i.name === "pixel.png")!.id,
    );
    const targetEmpty = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/resources/${files.items.find((i) => i.name === "empty.txt")!.id}/content`,
      { headers: { Cookie: targetOwnerCookie } },
    );
    assert.equal(targetEmpty.status, 200);
    assert.equal(targetEmpty.body.byteLength, 0);
    // Public share ID and content preserved.
    const publicContent = await httpsRequest(target.origin, "GET", share.contentUrl);
    assert.equal(publicContent.status, 200);
    assert.equal(publicContent.text, "hello world");
    // Grant + grant-bound device credential policy preserved (read works, write denied).
    assert.equal(
      (
        await httpsRequest(target.origin, "GET", "/dav/Docs/hello.txt", {
          headers: { Authorization: basic("guest", guestCredential.secret) },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await httpsRequest(target.origin, "PUT", "/dav/Docs/guest-write.txt", {
          headers: { Authorization: basic("guest", guestCredential.secret) },
          body: "nope",
        })
      ).status,
      403,
    );
    // Revoked credential stays revoked.
    assert.equal(
      (
        await httpsRequest(target.origin, "GET", "/dav/Docs/hello.txt", {
          headers: {
            Authorization: basic("owner", revokedCredential.credential.secret),
          },
        })
      ).status,
      401,
    );
    // Active DAV lock and owner XML migrated; unlock allows writes again.
    const lockedWrite = await httpsRequest(target.origin, "PUT", "/dav/Docs/hello.txt", {
      headers: { Authorization: basic("owner", ownerSecret) },
      body: "blocked",
    });
    assert.equal(lockedWrite.status, 423, lockedWrite.text);
    assert.equal(
      (
        await httpsRequest(target.origin, "UNLOCK", "/dav/Docs/hello.txt", {
          headers: {
            Authorization: basic("owner", ownerSecret),
            "Lock-Token": lockToken,
          },
        })
      ).status,
      204,
    );
    // Quota policy preserved exactly.
    assert.equal(
      (
        await httpsRequest(target.origin, "PUT", "/dav/Docs/over-quota.txt", {
          headers: { Authorization: basic("owner", ownerSecret) },
          body: "x",
        })
      ).status,
      507,
    );
    // Change cursor from source remains valid and new changes continue after imported history.
    const targetChanges = await httpsRequest(
      target.origin,
      "GET",
      `/api/sync/changes?path=%2F&cursor=${cursorBefore}&limit=200`,
      { headers: { Authorization: basic("owner", ownerSecret) } },
    );
    assert.equal(targetChanges.status, 200, targetChanges.text);
    const targetDelta = targetChanges.json() as {
      changes: { path: string }[];
      nextCursor: string;
      hasMore: boolean;
    };
    assert.equal(targetDelta.hasMore, false);
    assert.equal(targetDelta.nextCursor, cursorBefore);
    // Audit events preserved and new writes work after import.
    const audit = await httpsRequest(target.origin, "GET", "/api/v1/admin/audit?limit=100", {
      headers: { Cookie: targetAdminCookie },
    });
    assert.ok(
      (audit.json() as { events: { kind: string }[] }).events.some(
        (event) => event.kind === "grant.created",
      ),
    );
    const preview = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/resources/${files.items.find((i) => i.name === "pixel.png")!.id}/content?preview=1`,
      { headers: { Cookie: targetOwnerCookie } },
    );
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(preview.body, png);
  } finally {
    await source?.close();
    await target?.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function createWorkerInstance(tls: { cert: Buffer; key: Buffer }) {
  const { env, dispose } = await createTestEnv();
  await applyMigrations(env.DB);
  const server = await startWorkerHttps(env, tls, "worker");
  return {
    env,
    server,
    async close() {
      await server.close();
      await dispose();
    },
  };
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

it("migrates across Cloudflare Worker D1/R2 and Standalone in both directions with the same CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-migrate-cross-"));
  const tls = await generateTls(root);
  const workerArchive = join(root, "worker-source.davora.tar");
  const standaloneArchive = join(root, "standalone-source.davora.tar");
  const worker = await createWorkerInstance(tls);
  const workerTarget = await createWorkerInstance(tls);
  let standalone: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  try {
    // Populate a source instance running the Cloudflare Worker build with D1/R2 bindings.
    const sourceAdmin = await setupAdmin(worker.server.origin);
    await createUser(worker.server.origin, sourceAdmin.cookie, "owner");
    const guest = await createUser(worker.server.origin, sourceAdmin.cookie, "guest");
    const ownerCookie = await login(worker.server.origin, "owner");
    const guestCookie = await login(worker.server.origin, "guest");
    const rootId = (
      (
        await httpsRequest(worker.server.origin, "GET", "/api/v1/resources", {
          headers: { Cookie: ownerCookie },
        })
      ).json() as { items: { id: string }[] }
    ).items[0]!.id;
    assert.equal(
      (
        await httpsRequest(worker.server.origin, "POST", "/api/v1/resources", {
          headers: { Cookie: ownerCookie },
          json: { parentId: rootId, name: "Docs" },
        })
      ).status,
      201,
    );
    const docsId = (
      (
        await httpsRequest(worker.server.origin, "GET", `/api/v1/resources?parentId=${rootId}`, {
          headers: { Cookie: ownerCookie },
        })
      ).json() as { items: { id: string }[] }
    ).items[0]!.id;
    const payload = Buffer.from("cloud worker file contents\n", "utf8");
    assert.equal(
      (
        await httpsRequest(
          worker.server.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${docsId}&name=cloud.txt`,
          { headers: { Cookie: ownerCookie }, body: payload },
        )
      ).status,
      201,
    );
    const docsListing = (
      await httpsRequest(worker.server.origin, "GET", `/api/v1/resources?parentId=${docsId}`, {
        headers: { Cookie: ownerCookie },
      })
    ).json() as { items: { id: string; name: string }[] };
    const cloudFile = docsListing.items.find((item) => item.name === "cloud.txt")!;
    assert.equal(
      (
        await httpsRequest(
          worker.server.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${docsId}&name=empty.txt`,
          { headers: { Cookie: ownerCookie }, body: "" },
        )
      ).status,
      201,
    );
    const emptyFile = (
      (
        await httpsRequest(worker.server.origin, "GET", `/api/v1/resources?parentId=${docsId}`, {
          headers: { Cookie: ownerCookie },
        })
      ).json() as { items: { id: string; name: string }[] }
    ).items.find((item) => item.name === "empty.txt")!;
    const ownerCredential = (
      await httpsRequest(worker.server.origin, "POST", "/api/v1/credentials", {
        headers: { Cookie: ownerCookie },
        json: { label: "owner-device", scope: "/", permission: "write" },
      })
    ).json() as { credential: { secret: string } };
    const ownerSecret = ownerCredential.credential.secret;
    const davPayload = Buffer.from("worker dav bytes", "utf8");
    assert.equal(
      (
        await httpsRequest(worker.server.origin, "PUT", "/dav/Docs/dav.bin", {
          headers: { Authorization: basic("owner", ownerSecret) },
          body: davPayload,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(worker.server.origin, "POST", `/api/v1/admin/users/${guest.id}/grants`, {
          headers: { Cookie: sourceAdmin.cookie },
          json: { resourceId: docsId, permission: "read" },
        })
      ).status,
      201,
    );
    const guestCredential = (
      await httpsRequest(worker.server.origin, "POST", "/api/v1/credentials", {
        headers: { Cookie: guestCookie },
        json: { label: "guest-read", resourceId: docsId, permission: "read" },
      })
    ).json() as { credential: { secret: string } };
    const share = (
      (
        await httpsRequest(worker.server.origin, "POST", "/api/v1/admin/public-files", {
          headers: { Cookie: sourceAdmin.cookie },
          json: { resourceId: cloudFile.id },
        })
      ).json() as { publicFile: { id: string } }
    ).publicFile;

    const exported = await runCli(
      [
        "export",
        "--url",
        worker.server.origin,
        "--user",
        "admin",
        "--output",
        workerArchive,
        "--insecure",
        "--source-label",
        "cloudflare-worker",
      ],
      PASSWORD,
    );
    assert.equal(exported.code, 0, exported.stderr + exported.stdout);
    const archive = await inspectArchive(workerArchive);
    assert.equal(archive.manifest.stats.users, 3);
    assert.equal(archive.manifest.stats.files, 3);
    assert.equal(archive.manifest.stats.totalBytes, 43);
    assert.equal(archive.manifest.objects.length, 3);
    assert.equal(archive.manifest.source.label, "cloudflare-worker");

    // Import into a fresh Standalone target.
    standalone = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "standalone", "database", "davora.sqlite"),
      filesDir: join(root, "standalone", "files"),
      tempDir: join(root, "standalone", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    await setupAdmin(standalone.origin, "admin", OTHER_PASSWORD);
    const imported = await runCli(
      [
        "import",
        "--url",
        standalone.origin,
        "--user",
        "admin",
        "--input",
        workerArchive,
        "--backup",
        join(root, "standalone-backup.davora.tar"),
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.equal(imported.code, 0, imported.stderr + imported.stdout);
    const standaloneOwner = await login(standalone.origin, "owner");
    assert.equal(
      (
        (
          await httpsRequest(standalone.origin, "GET", "/api/v1/resources", {
            headers: { Cookie: standaloneOwner },
          })
        ).json() as { items: { id: string }[] }
      ).items[0]!.id,
      rootId,
    );
    const standaloneCloud = await httpsRequest(
      standalone.origin,
      "GET",
      `/api/v1/resources/${cloudFile.id}/content`,
      { headers: { Cookie: standaloneOwner } },
    );
    assert.equal(standaloneCloud.status, 200);
    assert.deepEqual(standaloneCloud.body, payload);
    const standaloneEmpty = await httpsRequest(
      standalone.origin,
      "GET",
      `/api/v1/resources/${emptyFile.id}/content`,
      { headers: { Cookie: standaloneOwner } },
    );
    assert.equal(standaloneEmpty.status, 200);
    assert.equal(standaloneEmpty.body.byteLength, 0);
    assert.equal(
      (
        await httpsRequest(standalone.origin, "GET", `/dav/Docs/dav.bin`, {
          headers: { Authorization: basic("owner", ownerSecret) },
        })
      ).body.toString("utf8"),
      "worker dav bytes",
    );
    assert.equal(
      (
        await httpsRequest(standalone.origin, "PUT", "/dav/Docs/denied.txt", {
          headers: { Authorization: basic("guest", guestCredential.credential.secret) },
          body: "denied",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await httpsRequest(standalone.origin, "GET", `/api/v1/public/files/${share.id}/content`)
      ).body.toString("utf8"),
      payload.toString("utf8"),
    );

    // Export the migrated Standalone instance and import it back into a fresh Worker D1/R2 target.
    const exportedAgain = await runCli(
      [
        "export",
        "--url",
        standalone.origin,
        "--user",
        "admin",
        "--output",
        standaloneArchive,
        "--insecure",
        "--source-label",
        "standalone",
      ],
      PASSWORD,
    );
    assert.equal(exportedAgain.code, 0, exportedAgain.stderr + exportedAgain.stdout);
    // Non-admin users cannot use migration administration endpoints.
    assert.equal(
      (
        await httpsRequest(standalone.origin, "POST", "/api/v1/admin/migration/freeze", {
          headers: { Cookie: standaloneOwner },
          json: {},
        })
      ).status,
      403,
    );
    await setupAdmin(workerTarget.server.origin, "admin", OTHER_PASSWORD);
    const importedWorker = await runCli(
      [
        "import",
        "--url",
        workerTarget.server.origin,
        "--user",
        "admin",
        "--input",
        standaloneArchive,
        "--backup",
        join(root, "worker-target-backup.davora.tar"),
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.equal(importedWorker.code, 0, importedWorker.stderr + importedWorker.stdout);
    const workerOwner = await login(workerTarget.server.origin, "owner");
    const workerCloud = await httpsRequest(
      workerTarget.server.origin,
      "GET",
      `/api/v1/resources/${cloudFile.id}/content`,
      { headers: { Cookie: workerOwner } },
    );
    assert.equal(workerCloud.status, 200);
    assert.equal(sha256(workerCloud.body), sha256(payload));
    const workerEmpty = await httpsRequest(
      workerTarget.server.origin,
      "GET",
      `/api/v1/resources/${emptyFile.id}/content`,
      { headers: { Cookie: workerOwner } },
    );
    assert.equal(workerEmpty.status, 200);
    assert.equal(workerEmpty.body.byteLength, 0);
    assert.equal(
      (
        await httpsRequest(workerTarget.server.origin, "GET", `/dav/Docs/dav.bin`, {
          headers: { Authorization: basic("owner", ownerSecret) },
        })
      ).body.toString("utf8"),
      "worker dav bytes",
    );
    assert.equal(
      (
        await httpsRequest(
          workerTarget.server.origin,
          "GET",
          `/api/v1/public/files/${share.id}/content`,
        )
      ).body.toString("utf8"),
      payload.toString("utf8"),
    );
  } finally {
    await standalone?.close();
    await worker.close();
    await workerTarget.close();
    await rm(root, { recursive: true, force: true });
  }
});

function archiveEntryBuffer(full: Buffer, entry: { offset: number; size: number }): Buffer {
  return Buffer.from(full.subarray(entry.offset, entry.offset + entry.size));
}

it("interrupted import resumes after storage failure and restart while preserving target state", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-migrate-resume-"));
  const tls = await generateTls(root);
  const archivePath = join(root, "source.davora.tar");
  const targetFiles = join(root, "target", "files");
  const targetTmp = join(root, "target", "tmp");
  let source: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  let target: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  const writeState = { fail: true };
  async function writeChunkHook(
    handle: Awaited<ReturnType<typeof import("node:fs/promises").open>>,
    chunk: Uint8Array,
  ) {
    if (writeState.fail) throw new Error("simulated storage failure");
    let offset = 0;
    while (offset < chunk.byteLength) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
      if (bytesWritten <= 0) throw new Error("Short write");
      offset += bytesWritten;
    }
  }
  try {
    source = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "source", "database", "davora.sqlite"),
      filesDir: join(root, "source", "files"),
      tempDir: join(root, "source", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    const sourceAdmin = await setupAdmin(source.origin);
    const owner = await createUser(source.origin, sourceAdmin.cookie, "owner");
    const ownerCookie = await login(source.origin, "owner");
    const rootId = (
      (
        await httpsRequest(source.origin, "GET", "/api/v1/resources", {
          headers: { Cookie: ownerCookie },
        })
      ).json() as { items: { id: string }[] }
    ).items[0]!.id;
    const big = Buffer.alloc(256 * 1024);
    for (let index = 0; index < big.byteLength; index++) big[index] = (index * 17) & 255;
    assert.equal(
      (
        await httpsRequest(
          source.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${rootId}&name=big.bin`,
          { headers: { Cookie: ownerCookie }, body: big },
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(
          source.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${rootId}&name=small.txt`,
          { headers: { Cookie: ownerCookie }, body: "small" },
        )
      ).status,
      201,
    );
    const bigFile = (
      (
        await httpsRequest(source.origin, "GET", `/api/v1/resources?parentId=${rootId}`, {
          headers: { Cookie: ownerCookie },
        })
      ).json() as { items: { id: string; name: string }[] }
    ).items.find((item) => item.name === "big.bin")!;
    const exported = await runCli(
      ["export", "--url", source.origin, "--user", "admin", "--output", archivePath, "--insecure"],
      PASSWORD,
    );
    assert.equal(exported.code, 0, exported.stderr + exported.stdout);
    const archive = await inspectArchive(archivePath);

    const options = {
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "target", "database", "davora.sqlite"),
      filesDir: targetFiles,
      tempDir: targetTmp,
      staticDir: null,
      tls,
      maintenanceSchedule: false,
      writeChunkHook,
    };
    target = await createStandaloneServer(options);
    await setupAdmin(target.origin, "admin", OTHER_PASSWORD);
    const interrupted = await runCli(
      [
        "import",
        "--url",
        target.origin,
        "--user",
        "admin",
        "--input",
        archivePath,
        "--backup",
        join(root, "target-backup.davora.tar"),
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.notEqual(interrupted.code, 0);
    const sessionMatch = /session ([a-f0-9-]+)/i.exec(interrupted.stderr);
    assert.ok(sessionMatch, interrupted.stderr);
    const sessionId = sessionMatch[1]!;
    assert.match(interrupted.stderr, /re-run the same import command to resume/);
    // Target writes are paused and the target metadata is untouched.
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/auth/login", {
          json: { username: "owner", password: PASSWORD },
        })
      ).status,
      401,
    );
    const targetAdmin = await login(target.origin, "admin", OTHER_PASSWORD);
    const status = await httpsRequest(target.origin, "GET", "/api/v1/admin/migration/status", {
      headers: { Cookie: targetAdmin },
    });
    assert.equal(status.status, 200);
    const statusBody = status.json() as {
      frozen: boolean;
      freeze: { kind: string };
      importSession: { id: string; uploadedCount: number };
    };
    assert.equal(statusBody.frozen, true);
    assert.equal(statusBody.freeze.kind, "import");
    assert.equal(statusBody.importSession.id, sessionId);
    assert.ok(statusBody.importSession.uploadedCount < archive.manifest.objects.length);
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/admin/system/maintenance", {
          headers: { Cookie: targetAdmin },
          json: {},
        })
      ).status,
      423,
    );
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/admin/migration/freeze", {
          headers: { Cookie: targetAdmin },
          json: {},
        })
      ).status,
      409,
    );
    // Still only the fresh target admin scaffold exists.
    const scaffold = await httpsRequest(target.origin, "GET", "/api/v1/resources", {
      headers: { Cookie: targetAdmin },
    });
    assert.equal((scaffold.json() as { items: unknown[] }).items.length, 1);
    const targetTempEntries = await import("node:fs/promises").then((fs) =>
      fs.readdir(targetTmp).catch(() => []),
    );
    assert.ok(
      targetTempEntries.every((name) => !name.startsWith(".upload-")),
      `stale temp files: ${targetTempEntries.join(",")}`,
    );

    // Simulate a target restart: freeze and partial upload progress survive.
    await target.close();
    writeState.fail = false;
    target = await createStandaloneServer(options);
    const adminAfterRestart = await login(target.origin, "admin", OTHER_PASSWORD);
    const resumedStatus = await httpsRequest(
      target.origin,
      "GET",
      "/api/v1/admin/migration/status",
      { headers: { Cookie: adminAfterRestart } },
    );
    assert.equal((resumedStatus.json() as { frozen: boolean }).frozen, true);
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/resources", {
          headers: { Cookie: adminAfterRestart },
          json: { parentId: "missing", name: "blocked" },
        })
      ).status,
      423,
    );
    const resumed = await runCli(
      [
        "import",
        "--url",
        target.origin,
        "--user",
        "admin",
        "--input",
        archivePath,
        "--backup",
        join(root, "unused-backup.davora.tar"),
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.equal(resumed.code, 0, resumed.stderr + resumed.stdout);
    assert.match(resumed.stdout, new RegExp(`Resuming interrupted import session ${sessionId}`));
    const targetOwner = await login(target.origin, "owner");
    const downloaded = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/resources/${bigFile.id}/content`,
      { headers: { Cookie: targetOwner } },
    );
    assert.equal(downloaded.status, 200);
    assert.equal(sha256(downloaded.body), sha256(big));
    assert.ok(owner.username === "owner");
  } finally {
    await source?.close();
    await target?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("checksum and stored-object failures block cutover, while repair or cancel leaves a usable target", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-migrate-checksum-"));
  const tls = await generateTls(root);
  const archivePath = join(root, "source.davora.tar");
  let source: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  let target: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  let cancelTarget: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  try {
    source = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "source", "database", "davora.sqlite"),
      filesDir: join(root, "source", "files"),
      tempDir: join(root, "source", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    const sourceAdmin = await setupAdmin(source.origin);
    await createUser(source.origin, sourceAdmin.cookie, "owner");
    const ownerLogin = await login(source.origin, "owner");
    const rootId = (
      (
        await httpsRequest(source.origin, "GET", "/api/v1/resources", {
          headers: { Cookie: ownerLogin },
        })
      ).json() as { items: { id: string }[] }
    ).items[0]!.id;
    assert.equal(
      (
        await httpsRequest(
          source.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${rootId}&name=one.txt`,
          { headers: { Cookie: ownerLogin }, body: "object one" },
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(
          source.origin,
          "POST",
          `/api/v1/resources/upload?parentId=${rootId}&name=two.txt`,
          { headers: { Cookie: ownerLogin }, body: "object two contents" },
        )
      ).status,
      201,
    );
    const exported = await runCli(
      ["export", "--url", source.origin, "--user", "admin", "--output", archivePath, "--insecure"],
      PASSWORD,
    );
    assert.equal(exported.code, 0, exported.stderr + exported.stdout);
    const archive = await inspectArchive(archivePath);
    const fullArchive = await readFile(archivePath);
    const badArchivePath = join(root, "corrupt.davora.tar");
    const badArchive = Buffer.from(fullArchive);
    const badEntry = archive.entries.get("objects/" + archive.manifest.objects[0]!.key)!;
    badArchive[badEntry.offset] = badArchive[badEntry.offset]! ^ 0xff;
    await writeFile(badArchivePath, badArchive);
    const badVerify = await runCli(["verify", "--input", badArchivePath]);
    assert.notEqual(badVerify.code, 0);
    assert.match(badVerify.stderr, /checksum mismatch|checksum/i);

    target = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "target", "database", "davora.sqlite"),
      filesDir: join(root, "target", "files"),
      tempDir: join(root, "target", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    await setupAdmin(target.origin, "admin", OTHER_PASSWORD);
    let targetAdmin = await login(target.origin, "admin", OTHER_PASSWORD);
    const created = await httpsRequest(
      target.origin,
      "POST",
      "/api/v1/admin/migration/import/sessions",
      {
        headers: { Cookie: targetAdmin },
        json: { manifest: archive.manifest },
      },
    );
    assert.equal(created.status, 201, created.text);
    const sessionId = (created.json() as { session: { id: string } }).session.id;
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/admin/migration/import/sessions", {
          headers: { Cookie: targetAdmin },
          json: { manifest: archive.manifest },
        })
      ).status,
      409,
    );
    // A corrupted upload is rejected before recording progress.
    const first = archive.manifest.objects[0]!;
    const firstBytes = archiveEntryBuffer(
      fullArchive,
      archive.entries.get("objects/" + first.key)!,
    );
    const corruptUpload = Buffer.from(firstBytes);
    corruptUpload[0] = corruptUpload[0]! ^ 0xff;
    const mismatch = await httpsRequest(
      target.origin,
      "PUT",
      `/api/v1/admin/migration/import/sessions/${sessionId}/objects?key=${encodeURIComponent(first.key)}`,
      {
        headers: { Cookie: targetAdmin, "Content-Type": "application/octet-stream" },
        body: corruptUpload,
      },
    );
    assert.equal(mismatch.status, 422, mismatch.text);
    assert.equal((mismatch.json() as { code: string }).code, "checksum_mismatch");
    const detail = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/admin/migration/import/sessions/${sessionId}`,
      { headers: { Cookie: targetAdmin } },
    );
    assert.equal(
      (detail.json() as { session: { uploadedCount: number } }).session.uploadedCount,
      0,
    );

    // Upload metadata and all valid objects.
    const metadataUpload = await httpsRequest(
      target.origin,
      "PUT",
      `/api/v1/admin/migration/import/sessions/${sessionId}/metadata`,
      {
        headers: { Cookie: targetAdmin, "Content-Type": "application/json" },
        body: archive.metadataBytes,
      },
    );
    assert.equal(metadataUpload.status, 200, metadataUpload.text);
    for (const object of archive.manifest.objects) {
      const bytes = archiveEntryBuffer(fullArchive, archive.entries.get("objects/" + object.key)!);
      const uploaded = await httpsRequest(
        target.origin,
        "PUT",
        `/api/v1/admin/migration/import/sessions/${sessionId}/objects?key=${encodeURIComponent(object.key)}`,
        {
          headers: { Cookie: targetAdmin, "Content-Type": "application/octet-stream" },
          body: bytes,
        },
      );
      assert.equal(uploaded.status, 200, uploaded.text);
    }
    // Corrupt a stored object after upload: finalize must refuse and preserve target metadata.
    const corruptedKey = first.key;
    const targetObjectPath = join(root, "target", "files", corruptedKey);
    const corrupted = Buffer.from(firstBytes);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    await writeFile(targetObjectPath, corrupted);
    const failedFinalize = await httpsRequest(
      target.origin,
      "POST",
      `/api/v1/admin/migration/import/sessions/${sessionId}/finalize`,
      { headers: { Cookie: targetAdmin }, json: {} },
    );
    assert.equal(failedFinalize.status, 422, failedFinalize.text);
    assert.equal((failedFinalize.json() as { code: string }).code, "object_verification_failed");
    const afterFailure = await httpsRequest(
      target.origin,
      "GET",
      `/api/v1/admin/migration/import/sessions/${sessionId}`,
      { headers: { Cookie: targetAdmin } },
    );
    assert.ok(
      !(
        afterFailure.json() as { session: { uploadedKeys: string[] } }
      ).session.uploadedKeys.includes(corruptedKey),
      "failed object is scheduled for re-upload on resume",
    );
    // Target remains frozen, unchanged, and the target admin still works.
    const stillFrozen = await httpsRequest(target.origin, "GET", "/api/v1/admin/migration/status", {
      headers: { Cookie: targetAdmin },
    });
    assert.equal((stillFrozen.json() as { frozen: boolean }).frozen, true);
    const unchangedResources = await httpsRequest(target.origin, "GET", "/api/v1/resources", {
      headers: { Cookie: targetAdmin },
    });
    assert.equal((unchangedResources.json() as { items: unknown[] }).items.length, 1);
    // Repair the stored object and retry finalize.
    const repaired = await httpsRequest(
      target.origin,
      "PUT",
      `/api/v1/admin/migration/import/sessions/${sessionId}/objects?key=${encodeURIComponent(corruptedKey)}`,
      {
        headers: { Cookie: targetAdmin, "Content-Type": "application/octet-stream" },
        body: firstBytes,
      },
    );
    assert.equal(repaired.status, 200, repaired.text);
    const finalized = await httpsRequest(
      target.origin,
      "POST",
      `/api/v1/admin/migration/import/sessions/${sessionId}/finalize`,
      { headers: { Cookie: targetAdmin }, json: {} },
    );
    assert.equal(finalized.status, 200, finalized.text);
    const report = finalized.json() as {
      committed: boolean;
      verification: { users: number; files: number; totalBytes: number; objectCount: number };
    };
    assert.equal(report.committed, true);
    assert.equal(report.verification.users, archive.manifest.stats.users);
    assert.equal(report.verification.files, archive.manifest.stats.files);
    assert.equal(report.verification.totalBytes, archive.manifest.stats.totalBytes);
    assert.equal(report.verification.objectCount, archive.manifest.objects.length);
    const adminAfterImport = await login(target.origin, "admin", PASSWORD);
    assert.equal(
      await httpsRequest(target.origin, "GET", "/api/v1/admin/migration/status", {
        headers: { Cookie: adminAfterImport },
      }).then((response) => (response.json() as { frozen: boolean }).frozen),
      false,
    );
    const ownerTarget = await login(target.origin, "owner");
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/resources", {
          headers: { Cookie: ownerTarget },
          json: {
            parentId: await httpsRequest(target.origin, "GET", "/api/v1/resources", {
              headers: { Cookie: ownerTarget },
            }).then((r) => (r.json() as { items: { id: string }[] }).items[0]!.id),
            name: "after-import",
          },
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(target.origin, "POST", "/api/v1/auth/login", {
          json: { username: "admin", password: OTHER_PASSWORD },
        })
      ).status,
      401,
    );

    const nonEmptyBackup = join(root, "target-nonempty-backup.davora.tar");
    const rejectedImport = await runCli(
      [
        "import",
        "--url",
        target.origin,
        "--user",
        "admin",
        "--input",
        archivePath,
        "--backup",
        nonEmptyBackup,
        "--insecure",
      ],
      PASSWORD,
    );
    assert.notEqual(rejectedImport.code, 0);
    assert.match(rejectedImport.stderr, /target_not_empty/);
    assert.ok((await stat(nonEmptyBackup)).size > 0);
    assert.equal(
      (
        (
          await httpsRequest(target.origin, "GET", "/api/v1/admin/migration/status", {
            headers: { Cookie: adminAfterImport },
          })
        ).json() as { frozen: boolean }
      ).frozen,
      false,
    );

    // Cancel cleans uploaded objects and unfreezes a fresh target without touching metadata.
    cancelTarget = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "cancel", "database", "davora.sqlite"),
      filesDir: join(root, "cancel", "files"),
      tempDir: join(root, "cancel", "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    await setupAdmin(cancelTarget.origin, "admin", OTHER_PASSWORD);
    targetAdmin = await login(cancelTarget.origin, "admin", OTHER_PASSWORD);
    const cancelSession = await httpsRequest(
      cancelTarget.origin,
      "POST",
      "/api/v1/admin/migration/import/sessions",
      { headers: { Cookie: targetAdmin }, json: { manifest: archive.manifest } },
    );
    const cancelId = (cancelSession.json() as { session: { id: string } }).session.id;
    assert.equal(
      (
        await httpsRequest(
          cancelTarget.origin,
          "PUT",
          `/api/v1/admin/migration/import/sessions/${cancelId}/objects?key=${encodeURIComponent(first.key)}`,
          {
            headers: { Cookie: targetAdmin, "Content-Type": "application/octet-stream" },
            body: firstBytes,
          },
        )
      ).status,
      200,
    );
    assert.ok((await stat(join(root, "cancel", "files", first.key))).isFile());
    const cancelled = await httpsRequest(
      cancelTarget.origin,
      "DELETE",
      `/api/v1/admin/migration/import/sessions/${cancelId}`,
      { headers: { Cookie: targetAdmin } },
    );
    assert.equal(cancelled.status, 204, cancelled.text);
    await assert.rejects(() => stat(join(root, "cancel", "files", first.key)), /ENOENT/);
    const cancelStatus = await httpsRequest(
      cancelTarget.origin,
      "GET",
      "/api/v1/admin/migration/status",
      { headers: { Cookie: targetAdmin } },
    );
    assert.equal((cancelStatus.json() as { frozen: boolean }).frozen, false);
    const badImport = await runCli(
      [
        "import",
        "--url",
        cancelTarget.origin,
        "--user",
        "admin",
        "--input",
        badArchivePath,
        "--skip-target-backup",
        "--insecure",
      ],
      OTHER_PASSWORD,
    );
    assert.notEqual(badImport.code, 0);
    assert.match(badImport.stderr, /checksum/i);
    assert.equal(
      (
        (
          await httpsRequest(cancelTarget.origin, "GET", "/api/v1/admin/migration/status", {
            headers: { Cookie: targetAdmin },
          })
        ).json() as { frozen: boolean }
      ).frozen,
      false,
    );
    const cancelRoot = await httpsRequest(cancelTarget.origin, "GET", "/api/v1/resources", {
      headers: { Cookie: targetAdmin },
    });
    const cancelRootId = (cancelRoot.json() as { items: { id: string }[] }).items[0]!.id;
    assert.equal(
      (
        await httpsRequest(cancelTarget.origin, "POST", "/api/v1/resources", {
          headers: { Cookie: targetAdmin },
          json: { parentId: cancelRootId, name: "usable" },
        })
      ).status,
      201,
    );
  } finally {
    await source?.close();
    await target?.close();
    await cancelTarget?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("admin maintenance runs shared cleanup across time and is blocked while writes are frozen", async () => {
  const root = await mkdtemp(join(tmpdir(), "davora-migrate-maintenance-"));
  const tls = await generateTls(root);
  let server: Awaited<ReturnType<typeof createStandaloneServer>> | undefined;
  try {
    server = await createStandaloneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "database", "davora.sqlite"),
      filesDir: join(root, "files"),
      tempDir: join(root, "tmp"),
      staticDir: null,
      tls,
      maintenanceSchedule: false,
    });
    const admin = await setupAdmin(server.origin);
    const credential = (
      (
        await httpsRequest(server.origin, "POST", "/api/v1/credentials", {
          headers: { Cookie: admin.cookie },
          json: { label: "cleanup", scope: "/", permission: "write" },
        })
      ).json() as { credential: { secret: string } }
    ).credential;
    const auth = basic("admin", credential.secret);
    assert.equal(
      (
        await httpsRequest(server.origin, "PUT", "/dav/temporary.txt", {
          headers: { Authorization: auth },
          body: "staged object",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await httpsRequest(server.origin, "DELETE", "/dav/temporary.txt", {
          headers: { Authorization: auth },
        })
      ).status,
      204,
    );
    const now = Date.now();
    const first = await httpsRequest(server.origin, "POST", "/api/v1/admin/system/maintenance", {
      headers: { Cookie: admin.cookie },
      json: { asOf: new Date(now + 25 * 60 * 60 * 1000).toISOString() },
    });
    assert.equal(first.status, 200, first.text);
    assert.equal((first.json() as { collected: number }).collected, 0);
    // The future asOf expired the previous session; log in again before the second pass.
    const admin2 = await login(server.origin, "admin", PASSWORD);
    const second = await httpsRequest(server.origin, "POST", "/api/v1/admin/system/maintenance", {
      headers: { Cookie: admin2 },
      json: { asOf: new Date(now + 50 * 60 * 60 * 1000).toISOString() },
    });
    assert.equal(second.status, 200, second.text);
    assert.ok((second.json() as { collected: number }).collected >= 1);
    const admin3 = await login(server.origin, "admin", PASSWORD);
    assert.equal(
      (
        await httpsRequest(server.origin, "GET", "/api/v1/auth/me", {
          headers: { Cookie: admin2 },
        })
      ).status,
      401,
    );
    const audit = await httpsRequest(server.origin, "GET", "/api/v1/admin/audit?limit=100", {
      headers: { Cookie: admin3 },
    });
    assert.ok(
      (audit.json() as { events: { kind: string }[] }).events.some(
        (event) => event.kind === "system.maintenance_run",
      ),
    );
    // While frozen, the maintenance mutation endpoint is blocked and cleanup is skipped.
    assert.equal(
      (
        await httpsRequest(server.origin, "POST", "/api/v1/admin/migration/freeze", {
          headers: { Cookie: admin3 },
          json: {},
        })
      ).status,
      201,
    );
    const blocked = await httpsRequest(server.origin, "POST", "/api/v1/admin/system/maintenance", {
      headers: { Cookie: admin3 },
      json: {},
    });
    assert.equal(blocked.status, 423, blocked.text);
    const unfreeze = await httpsRequest(server.origin, "POST", "/api/v1/admin/migration/unfreeze", {
      headers: { Cookie: admin3 },
      json: {},
    });
    assert.equal(unfreeze.status, 200, unfreeze.text);
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("import verification guard rejects mismatched totals in the commit transaction", async () => {
  const { openSqliteDatabase } = await import("../src/storage/sqlite.ts");
  const { applySqliteMigrations } = await import("../src/storage/sqlite.ts");
  const db = openSqliteDatabase(":memory:");
  try {
    applySqliteMigrations(db);
    await assert.rejects(
      () =>
        db
          .prepare(
            "INSERT INTO import_verifications(id,users,resources,files,total_bytes,changes) VALUES(1,1,1,0,0,0)",
          )
          .run(),
      /DAVORA_IMPORT_VERIFICATION_FAILED/,
    );
    await assert.rejects(
      () =>
        db.batch([
          db.prepare("INSERT INTO users(id,username) VALUES ('guard-user','guard-user')"),
          db.prepare(
            "INSERT INTO import_verifications(id,users,resources,files,total_bytes,changes) VALUES(1,99,1,0,0,0)",
          ),
        ]),
      /DAVORA_IMPORT_VERIFICATION_FAILED/,
    );
    assert.equal(await db.prepare("SELECT id FROM users WHERE id='guard-user'").first(), null);
    assert.equal(await db.prepare("SELECT id FROM import_verifications WHERE id=1").first(), null);
  } finally {
    db.close();
  }
});

it("migration CLI forwards Cloudflare Access environment and --header authentication headers", async () => {
  const received: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    received.push({ path: req.url ?? "", headers: req.headers });
    const allowed =
      req.headers["cf-access-client-id"] === "access-id" &&
      req.headers["cf-access-client-secret"] === "access-secret" &&
      req.headers["x-extra"] === "extra-value" &&
      req.headers["x-second"] === "second-value";
    if (!allowed) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Proxy denied" }));
      return;
    }
    if (req.url === "/api/v1/auth/login") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "__Host-davora_session=abc123; Path=/",
      });
      res.end(JSON.stringify({ user: { id: "admin", username: "admin", role: "admin" } }));
      return;
    }
    if (req.url === "/api/v1/admin/migration/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ frozen: false, freeze: null, importSession: null }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const denied = await runCli(["status", "--url", origin, "--user", "admin"], PASSWORD);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /403/);
    const allowed = await runCli(
      [
        "status",
        "--url",
        origin,
        "--user",
        "admin",
        "--header",
        "X-Extra: extra-value",
        "--header",
        "X-Second: second-value",
      ],
      PASSWORD,
      { CF_ACCESS_CLIENT_ID: "access-id", CF_ACCESS_CLIENT_SECRET: "access-secret" },
    );
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.match(allowed.stdout, /"frozen": false/);
    const paths = received.filter((item) => item.headers["x-extra"] === "extra-value");
    assert.ok(paths.some((item) => item.path === "/api/v1/auth/login"));
    assert.ok(paths.some((item) => item.path === "/api/v1/admin/migration/status"));
    assert.ok(
      paths.every(
        (item) =>
          item.headers["cf-access-client-id"] === "access-id" &&
          item.headers["cf-access-client-secret"] === "access-secret" &&
          item.headers["x-second"] === "second-value",
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("database freeze triggers fence in-flight mutations and Store.commit returns 423", async () => {
  const { openSqliteDatabase, applySqliteMigrations } = await import("../src/storage/sqlite.ts");
  const { Store, DavError } = await import("../src/dav/store.ts");
  const db = openSqliteDatabase(":memory:");
  try {
    applySqliteMigrations(db);
    await db.prepare("INSERT INTO users(id,username) VALUES('u','u')").run();
    await db
      .prepare(
        "INSERT INTO migration_freeze(id,token,kind,created_at) VALUES(1,'freeze-token','export','2026-01-01T00:00:00.000Z')",
      )
      .run();
    await assert.rejects(
      () => db.prepare("UPDATE users SET disabled_at='2026-01-01' WHERE id='u'").run(),
      /DAVORA_MIGRATION_FROZEN/,
    );
    await assert.rejects(
      () =>
        db
          .prepare(
            "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES('c','u','dev',?,'/','read')",
          )
          .bind("a".repeat(64))
          .run(),
      /DAVORA_MIGRATION_FROZEN/,
    );
    await assert.rejects(
      () => db.prepare("DELETE FROM dav_resources WHERE user_id='u' AND path='/'").run(),
      /DAVORA_MIGRATION_FROZEN/,
    );
    await assert.rejects(
      () =>
        db.prepare("INSERT INTO dav_commits(id,user_id,created_at) VALUES('op','u','now')").run(),
      /DAVORA_MIGRATION_FROZEN/,
    );
    const store = new Store(db, "u");
    const revision = await store.revision();
    await assert.rejects(
      () =>
        store.commit(revision, [
          store.statement("UPDATE dav_spaces SET revision=revision WHERE user_id='u'"),
        ]),
      (error: unknown) =>
        error instanceof DavError && error.status === 423 && error.code === "migration_frozen",
    );
    assert.equal(await store.revision(), revision);
    assert.ok(await db.prepare("SELECT token FROM migration_freeze WHERE id=1").first());
    await db.prepare("DELETE FROM migration_freeze WHERE id=1").run();
    await db.prepare("UPDATE users SET disabled_at=NULL WHERE id='u'").run();
    assert.equal(
      await db.prepare("SELECT disabled_at FROM users WHERE id='u'").first("disabled_at"),
      null,
    );
  } finally {
    db.close();
  }
});

it("validateMetadataDocument allows non-root folder shares and rejects root space shares", () => {
  const now = "2026-12-28T00:00:00.000Z";
  const manifest: ArchiveManifest = {
    format: "davora-archive",
    version: 1,
    archiveId: "test-archive",
    createdAt: now,
    generator: { name: "test", version: "0.2.0", schemaVersion: 1 },
    source: { label: "test" },
    metadata: { file: "metadata.json", sha256: "0".repeat(64), bytes: 10 },
    stats: {
      users: 1,
      resources: 2,
      files: 0,
      directories: 2,
      totalBytes: 0,
      changes: 0,
      objectCount: 0,
      objectBytes: 0,
    },
    objects: [],
  };
  const makeDoc = (resourceId: string): MetadataDocument => ({
    format: "davora-metadata",
    version: 1,
    schemaVersion: 1,
    exportedAt: now,
    tables: {
      users: [
        {
          id: "u-1",
          username: "admin",
          created_at: now,
          disabled_at: null,
          role: "admin",
          password_hash: null,
          auth_version: 0,
          quota_bytes: null,
        },
      ],
      credentials: [],
      directory_grants: [],
      dav_spaces: [{ user_id: "u-1", revision: 0 }],
      dav_usage: [{ user_id: "u-1", used_bytes: 0, file_count: 0, quota_start_bytes: null }],
      dav_resources: [
        {
          id: "root-1",
          user_id: "u-1",
          parent_id: null,
          path: "/",
          kind: "directory",
          object_key: null,
          size: 0,
          content_type: null,
          created_at: now,
          modified_at: now,
          version: "v-root",
          properties: "[]",
        },
        {
          id: "dir-1",
          user_id: "u-1",
          parent_id: "root-1",
          path: "/docs",
          kind: "directory",
          object_key: null,
          size: 0,
          content_type: null,
          created_at: now,
          modified_at: now,
          version: "v-dir",
          properties: "[]",
        },
      ],
      dav_uploads: [],
      dav_locks: [],
      dav_changes: [],
      public_shares: [
        { id: "share-1", resource_id: resourceId, created_by: "u-1", created_at: now },
      ],
      audit_events: [],
      instance_setup: [{ id: 1, initialized_at: now, initial_admin_id: "u-1" }],
    },
  });
  const ok = validateMetadataDocument(makeDoc("dir-1"), manifest);
  assert.deepEqual(ok.errors, []);
  const bad = validateMetadataDocument(makeDoc("root-1"), manifest);
  assert.ok(bad.errors.some((e) => e.includes("non-root file or directory")));
});
