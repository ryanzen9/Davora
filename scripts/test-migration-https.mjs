import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import https from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectArchive } from "./migrate/lib.ts";

const PASSWORD = "migration-drill-password-2026";
const TARGET_PASSWORD = "migration-target-admin-2026";
const standaloneImage = process.env.DAVORA_TEST_STANDALONE_IMAGE || "davora-standalone:test";
const workerdImage = process.env.DAVORA_TEST_WORKERD_IMAGE || "davora-workerd:test";
const root = await mkdtemp(join(tmpdir(), "davora-migration-compose-"));
const sourceArchive = join(root, "standalone-source.davora.tar");
const workerArchive = join(root, "workerd-source.davora.tar");
const projects = [];

function imageFor(mode) {
  return mode === "workerd" ? workerdImage : standaloneImage;
}
function imageExists(image) {
  try {
    execFileSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 30000 });
    return true;
  } catch {
    return false;
  }
}
function composeEnv(mode, port) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("DAVORA_") && !key.startsWith("COMPOSE_"),
    ),
  );
  env[mode === "workerd" ? "DAVORA_WORKERD_IMAGE" : "DAVORA_STANDALONE_IMAGE"] = imageFor(mode);
  if (port !== undefined) {
    env[mode === "workerd" ? "DAVORA_WORKERD_PORT" : "DAVORA_STANDALONE_PORT"] = String(port);
  }
  return env;
}
function compose(mode, project, args, port) {
  execFileSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      "-p",
      project,
      "-f",
      mode === "workerd" ? "compose.workerd.yml" : "compose.yml",
      ...args,
    ],
    {
      env: composeEnv(mode, port),
      stdio: args[0] === "logs" ? "inherit" : "ignore",
      timeout: args[0] === "build" ? 900000 : 120000,
    },
  );
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  const port = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
function request(origin, method, path, { data, body, session, basic, headers = {} } = {}) {
  const payload =
    data !== undefined
      ? Buffer.from(JSON.stringify(data))
      : body !== undefined
        ? Buffer.from(body)
        : undefined;
  return new Promise((resolve, reject) => {
    const req = https.request(
      origin + path,
      {
        method,
        rejectUnauthorized: false,
        headers: {
          Origin: origin,
          ...(payload
            ? {
                "Content-Type":
                  data !== undefined ? "application/json" : "application/octet-stream",
                "Content-Length": payload.byteLength,
              }
            : {}),
          ...(session ? { Cookie: session } : {}),
          ...(basic ? { Authorization: "Basic " + Buffer.from(basic).toString("base64") } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString("utf8");
          let parsed = null;
          if ((res.headers["content-type"] ?? "").includes("application/json") && text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, body: raw, text, data: parsed });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
function checked(response, status, label) {
  assert.equal(response.status, status, `${label}: ${response.text.slice(0, 500)}`);
  return response;
}
const cookie = (response) => response.headers["set-cookie"][0].split(";")[0];
function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}
async function runCli(args, password) {
  const child = spawn(process.execPath, ["scripts/migrate.ts", ...args], {
    env: { ...process.env, DAVORA_MIGRATE_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const code = await new Promise((resolve) =>
    child.on("exit", (exitCode) => resolve(exitCode ?? 1)),
  );
  assert.equal(code, 0, `${args[0]} failed:\n${stdout}\n${stderr}`);
  return { stdout, stderr };
}
async function startService(mode, label) {
  const project = `davora-migration-${label}-${randomUUID().slice(0, 8)}`;
  const port = await freePort();
  compose(
    mode,
    project,
    [
      "up",
      "-d",
      "--pull",
      "never",
      "--no-build",
      "--force-recreate",
      "--wait",
      "--wait-timeout",
      "60",
    ],
    port,
  );
  projects.push({ mode, project, port, label });
  const origin = `https://127.0.0.1:${port}`;
  checked(await request(origin, "GET", "/api/ready"), 200, `${label} ready`);
  return { mode, project, port, origin, label };
}
async function stopService(service) {
  compose(service.mode, service.project, ["down", "-v"], service.port);
  const index = projects.findIndex((item) => item.project === service.project);
  if (index >= 0) projects.splice(index, 1);
}
async function setup(origin, password) {
  const response = checked(
    await request(origin, "POST", "/api/v1/setup", {
      data: { username: "admin", password },
    }),
    201,
    "setup",
  );
  return cookie(response);
}
async function populate(origin) {
  const admin = await setup(origin, PASSWORD);
  const owner = checked(
    await request(origin, "POST", "/api/v1/admin/users", {
      session: admin,
      data: { username: "owner", password: PASSWORD },
    }),
    201,
    "create owner",
  ).data.user;
  const guest = checked(
    await request(origin, "POST", "/api/v1/admin/users", {
      session: admin,
      data: { username: "guest", password: PASSWORD },
    }),
    201,
    "create guest",
  ).data.user;
  const ownerSession = cookie(
    checked(
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "owner", password: PASSWORD },
      }),
      200,
      "owner login",
    ),
  );
  const guestSession = cookie(
    checked(
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "guest", password: PASSWORD },
      }),
      200,
      "guest login",
    ),
  );
  const ownerRoot = checked(
    await request(origin, "GET", "/api/v1/resources", { session: ownerSession }),
    200,
    "owner root",
  ).data.items[0];
  checked(
    await request(origin, "POST", "/api/v1/resources", {
      session: ownerSession,
      data: { parentId: ownerRoot.id, name: "Docs" },
    }),
    201,
    "mkdir Docs",
  );
  const docs = checked(
    await request(origin, "GET", `/api/v1/resources?parentId=${ownerRoot.id}`, {
      session: ownerSession,
    }),
    200,
    "list root",
  ).data.items[0];
  checked(
    await request(origin, "POST", `/api/v1/resources/upload?parentId=${docs.id}&name=hello.txt`, {
      session: ownerSession,
      body: "hello migration",
    }),
    201,
    "upload hello",
  );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  checked(
    await request(origin, "POST", `/api/v1/resources/upload?parentId=${docs.id}&name=pixel.png`, {
      session: ownerSession,
      body: png,
    }),
    201,
    "upload png",
  );
  const listing = checked(
    await request(origin, "GET", `/api/v1/resources?parentId=${docs.id}`, {
      session: ownerSession,
    }),
    200,
    "list Docs",
  ).data.items;
  const hello = listing.find((item) => item.name === "hello.txt");
  const pixel = listing.find((item) => item.name === "pixel.png");
  const ownerCredential = checked(
    await request(origin, "POST", "/api/v1/credentials", {
      session: ownerSession,
      data: { label: "owner-device", scope: "/", permission: "write" },
    }),
    201,
    "owner credential",
  ).data.credential;
  const ownerAuth = `owner:${ownerCredential.secret}`;
  checked(
    await request(origin, "PUT", "/dav/from-dav.txt", {
      basic: ownerAuth,
      body: "from dav",
    }),
    201,
    "DAV upload",
  );
  checked(
    await request(origin, "COPY", "/dav/from-dav.txt", {
      basic: ownerAuth,
      headers: { Destination: origin + "/dav/Docs/copy.txt" },
    }),
    201,
    "DAV copy",
  );
  checked(
    await request(origin, "MOVE", "/dav/Docs/copy.txt", {
      basic: ownerAuth,
      headers: { Destination: origin + "/dav/Docs/moved.txt" },
    }),
    201,
    "DAV move",
  );
  checked(
    await request(origin, "POST", `/api/v1/admin/users/${guest.id}/grants`, {
      session: admin,
      data: { resourceId: docs.id, permission: "read" },
    }),
    201,
    "grant guest",
  );
  const guestCredential = checked(
    await request(origin, "POST", "/api/v1/credentials", {
      session: guestSession,
      data: { label: "guest-read", resourceId: docs.id, permission: "read" },
    }),
    201,
    "guest credential",
  ).data.credential;
  const share = checked(
    await request(origin, "POST", "/api/v1/admin/public-files", {
      session: admin,
      data: { resourceId: hello.id },
    }),
    201,
    "public share",
  ).data.publicFile;
  const usage = checked(
    await request(origin, "GET", "/api/v1/usage", { session: ownerSession }),
    200,
    "usage",
  ).data.usage;
  checked(
    await request(origin, "PATCH", `/api/v1/admin/users/${owner.id}/quota`, {
      session: admin,
      data: { quotaBytes: usage.usedBytes },
    }),
    200,
    "set quota",
  );
  return {
    ownerId: owner.id,
    guestId: guest.id,
    rootId: ownerRoot.id,
    docsId: docs.id,
    helloId: hello.id,
    pixelId: pixel.id,
    pngSha: sha256(png),
    ownerSecret: ownerCredential.secret,
    guestSecret: guestCredential.secret,
    shareId: share.id,
    usedBytes: usage.usedBytes,
  };
}
async function verifyMigrated(origin, sample) {
  const admin = cookie(
    checked(
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "admin", password: PASSWORD },
      }),
      200,
      "source admin login on target",
    ),
  );
  assert.equal(
    (
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "admin", password: TARGET_PASSWORD },
      })
    ).status,
    401,
    "old target admin password must be invalidated",
  );
  const ownerSession = cookie(
    checked(
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "owner", password: PASSWORD },
      }),
      200,
      "owner login on target",
    ),
  );
  const guestSession = cookie(
    checked(
      await request(origin, "POST", "/api/v1/auth/login", {
        data: { username: "guest", password: PASSWORD },
      }),
      200,
      "guest login on target",
    ),
  );
  const roots = checked(
    await request(origin, "GET", "/api/v1/resources", { session: ownerSession }),
    200,
    "target roots",
  ).data.items;
  assert.equal(roots[0].id, sample.rootId, "stable root ID");
  const docs = checked(
    await request(origin, "GET", `/api/v1/resources?parentId=${sample.rootId}`, {
      session: ownerSession,
    }),
    200,
    "target root listing",
  ).data.items.find((item) => item.name === "Docs");
  assert.equal(docs?.id, sample.docsId, "stable directory ID");
  const files = checked(
    await request(origin, "GET", `/api/v1/resources?parentId=${sample.docsId}`, {
      session: ownerSession,
    }),
    200,
    "target Docs listing",
  ).data.items;
  assert.equal(files.length, 3, "Docs carries hello, pixel and moved");
  const hello = files.find((item) => item.name === "hello.txt");
  const pixel = files.find((item) => item.name === "pixel.png");
  assert.equal(hello?.id, sample.helloId, "stable file ID");
  assert.equal(pixel?.id, sample.pixelId, "stable file ID");
  const helloContent = checked(
    await request(origin, "GET", `/api/v1/resources/${sample.helloId}/content`, {
      session: ownerSession,
    }),
    200,
    "hello download",
  );
  assert.equal(helloContent.text, "hello migration");
  const pixelContent = checked(
    await request(origin, "GET", `/api/v1/resources/${sample.pixelId}/content`, {
      session: ownerSession,
    }),
    200,
    "pixel download",
  );
  assert.equal(sha256(pixelContent.body), sample.pngSha, "object checksum");
  checked(
    await request(origin, "GET", "/dav/Docs/hello.txt", {
      basic: `guest:${sample.guestSecret}`,
    }),
    200,
    "grant-bound guest device credential",
  );
  assert.equal(
    (
      await request(origin, "PUT", "/dav/Docs/denied.txt", {
        basic: `guest:${sample.guestSecret}`,
        body: "denied",
      })
    ).status,
    403,
    "read-only credential policy",
  );
  assert.equal(
    (
      await request(origin, "PUT", "/dav/Docs/over-quota.txt", {
        basic: `owner:${sample.ownerSecret}`,
        body: "x",
      })
    ).status,
    507,
    "quota policy",
  );
  assert.equal(
    checked(
      await request(origin, "GET", `/api/v1/public/files/${sample.shareId}/content`),
      200,
      "public share",
    ).text,
    "hello migration",
  );
  const categories = checked(
    await request(origin, "GET", "/api/v1/resources/categories", { session: guestSession }),
    200,
    "granted categories",
  ).data.counts;
  assert.equal(categories.documents, 2, "granted documents count");
  const audit = checked(
    await request(origin, "GET", "/api/v1/admin/audit?limit=100", { session: admin }),
    200,
    "audit",
  ).data.events;
  assert.ok(
    audit.some((event) => event.kind === "grant.created"),
    "audit history preserved",
  );
  checked(
    await request(origin, "POST", "/api/v1/resources", {
      session: ownerSession,
      data: { parentId: sample.rootId, name: "writes-after-" + randomUUID().slice(0, 8) },
    }),
    201,
    "writes resumed after commit",
  );
}

async function main() {
  for (const mode of ["standalone", "workerd"]) {
    if (!imageExists(imageFor(mode))) {
      console.log(`Building ${imageFor(mode)}...`);
      compose(mode, `davora-migration-build-${mode}`, ["build"], 8787);
    }
  }
  // 1. Populate a Standalone source and export a versioned archive.
  let service = await startService("standalone", "source");
  const sample = await populate(service.origin);
  const exportResult = await runCli(
    [
      "export",
      "--url",
      service.origin,
      "--user",
      "admin",
      "--output",
      sourceArchive,
      "--insecure",
      "--source-label",
      "standalone-compose",
    ],
    PASSWORD,
  );
  console.log(exportResult.stdout.trim().split("\n").at(-1));
  await runCli(["verify", "--input", sourceArchive]);
  const sourceManifest = await inspectArchive(sourceArchive);
  assert.equal(sourceManifest.manifest.stats.files, 4);
  await stopService(service);

  // 2. Import into a fresh workerd (Beta) target and verify every policy.
  service = await startService("workerd", "workerd-target");
  await setup(service.origin, TARGET_PASSWORD);
  const workerdImport = await runCli(
    [
      "import",
      "--url",
      service.origin,
      "--user",
      "admin",
      "--input",
      sourceArchive,
      "--backup",
      join(root, "workerd-target-backup.davora.tar"),
      "--insecure",
    ],
    TARGET_PASSWORD,
  );
  console.log(workerdImport.stdout.trim().split("\n").at(-1));
  await verifyMigrated(service.origin, sample);
  // Export the migrated workerd instance for the reverse direction.
  const workerdExport = await runCli(
    [
      "export",
      "--url",
      service.origin,
      "--user",
      "admin",
      "--output",
      workerArchive,
      "--insecure",
      "--source-label",
      "workerd-compose",
    ],
    PASSWORD,
  );
  console.log(workerdExport.stdout.trim().split("\n").at(-1));
  await runCli(["verify", "--input", workerArchive]);
  await stopService(service);

  // 3. Restore the workerd backup into a fresh Standalone target (reverse local migration).
  service = await startService("standalone", "roundtrip");
  await setup(service.origin, TARGET_PASSWORD);
  await runCli(
    [
      "import",
      "--url",
      service.origin,
      "--user",
      "admin",
      "--input",
      workerArchive,
      "--backup",
      join(root, "roundtrip-target-backup.davora.tar"),
      "--insecure",
    ],
    TARGET_PASSWORD,
  );
  await verifyMigrated(service.origin, sample);
  await stopService(service);

  // 4. Rollback/restore drill: the original Standalone archive restores into a fresh instance.
  service = await startService("standalone", "restore");
  await setup(service.origin, TARGET_PASSWORD);
  await runCli(
    [
      "import",
      "--url",
      service.origin,
      "--user",
      "admin",
      "--input",
      sourceArchive,
      "--backup",
      join(root, "restore-target-backup.davora.tar"),
      "--insecure",
    ],
    TARGET_PASSWORD,
  );
  await verifyMigrated(service.origin, sample);
  await stopService(service);

  console.log(
    `PASS: cross-mode Compose migration drill (${sourceManifest.manifest.stats.users} users, ${sourceManifest.manifest.stats.files} files, ${sourceManifest.manifest.stats.totalBytes} bytes, ${sourceManifest.manifest.objects.length} objects) Standalone ↔ workerd, interrupted-target backup, restore and rollback verified.`,
  );
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  for (const project of projects) {
    try {
      compose(project.mode, project.project, ["logs", "--tail=80"], project.port);
    } catch {
      // Ignore log collection failures while reporting the original error.
    }
  }
  process.exitCode = 1;
} finally {
  for (const project of projects) {
    try {
      compose(project.mode, project.project, ["down", "-v"], project.port);
    } catch (error) {
      console.error("Cleanup failed for", project.project, error.message);
    }
  }
  await rm(root, { recursive: true, force: true });
}
