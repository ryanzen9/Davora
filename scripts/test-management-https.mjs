import { terminate } from "./workerd/stop.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Real local Worker (not app.request), isolated D1/R2 and synthetic credentials.
// TLS validation is disabled only for this loopback self-signed test request.
const state = await mkdtemp(join(tmpdir(), "davora-management-https-"));
const workerd = process.argv.includes("--workerd");
const compose = process.argv.includes("--compose");
const project = "davora-test-" + randomUUID();
const cli = resolve("node_modules/cf/bin/cf");
let child,
  logs = "";
const server = createServer();
await new Promise((res, rej) => server.listen(0, "127.0.0.1", res).once("error", rej));
const port = server.address().port;
await new Promise((res, rej) => server.close((e) => (e ? rej(e) : res())));
const config = { ...process.env, CI: "true", DAVORA_STATE: state, DAVORA_PORT: String(port) };
const origin = `https://127.0.0.1:${port}`;
const api = "/api/v1",
  password = "local-test-password-2026";
function call(method, path, { data, session, basic, headers = {} } = {}) {
  const json = data !== undefined && typeof data !== "string" && !Buffer.isBuffer(data);
  const body = data === undefined ? undefined : Buffer.from(json ? JSON.stringify(data) : data);
  return new Promise((res, rej) => {
    const req = https.request(
      origin + path,
      {
        method,
        rejectUnauthorized: false,
        headers: {
          Origin: origin,
          ...(body
            ? {
                "Content-Type": json ? "application/json" : "application/octet-stream",
                "Content-Length": body.length,
              }
            : {}),
          ...(session ? { Cookie: session } : {}),
          ...(basic ? { Authorization: "Basic " + Buffer.from(basic).toString("base64") } : {}),
          ...headers,
        },
      },
      (r) => {
        const chunks = [];
        r.on("data", (b) => chunks.push(b));
        r.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let payload = text;
          if ((r.headers["content-type"] ?? "").includes("application/json") && text)
            payload = JSON.parse(text);
          res({ status: r.statusCode, headers: r.headers, body: payload });
        });
        r.on("error", rej);
      },
    );
    req.setTimeout(15000, () => req.destroy(Error("Loopback request timed out")));
    req.on("error", rej);
    req.end(body);
  });
}
function checked(response, status, label) {
  assert.equal(response.status, status, label);
  return response;
}
const cookie = (r) => r.headers["set-cookie"][0].split(";")[0];
function composeCommand(...args) {
  // Never use the operator's configured data mounts or project for destructive test cleanup.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("DAVORA_") && !key.startsWith("COMPOSE_"),
    ),
  );
  env[workerd ? "DAVORA_WORKERD_IMAGE" : "DAVORA_STANDALONE_IMAGE"] = workerd
    ? "davora-workerd:test"
    : "davora-standalone:test";
  env[workerd ? "DAVORA_WORKERD_PORT" : "DAVORA_STANDALONE_PORT"] = String(port);
  execFileSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      "-p",
      project,
      "-f",
      workerd ? "compose.workerd.yml" : "compose.yml",
      ...args,
    ],
    { env, stdio: "inherit", timeout: args[0] === "build" ? 900000 : 120000 },
  );
}
if (workerd && !compose) {
  config.DAVORA_WORKERD_DATA = join(state, "data");
  config.DAVORA_TLS_CERT = join(state, "cert.pem");
  config.DAVORA_TLS_KEY = join(state, "key.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    config.DAVORA_TLS_KEY,
    "-out",
    config.DAVORA_TLS_CERT,
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
  ]);
}
async function start({ restart = false } = {}) {
  if (compose) {
    composeCommand(
      "up",
      "-d",
      "--pull",
      "never",
      "--no-build",
      "--force-recreate",
      "--wait",
      "--wait-timeout",
      "60",
    );
    checked(await call("GET", "/api/ready"), 200, "storage readiness");
    assert.equal((await call("GET", "/ping")).body, "pong");
    return;
  }
  if (!workerd && !restart) {
    const migrate = spawnSync("bun", ["run", "db:local", "--persist-to", state], {
      env: config,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(migrate.status, 0, "Local migrations failed: " + (migrate.stderr ?? ""));
  }
  const image = workerd && process.env.DAVORA_TEST_WORKERD_IMAGE;
  const command = image
    ? [
        "docker",
        "run",
        "--rm",
        "--memory=768m",
        "-p",
        `127.0.0.1:${port}:8787`,
        "-v",
        state + ":/fixture",
        "-e",
        "DAVORA_WORKERD_DATA=/fixture/data",
        "-e",
        "DAVORA_HOST=0.0.0.0",
        "-e",
        "DAVORA_TLS_CERT=/fixture/cert.pem",
        "-e",
        "DAVORA_TLS_KEY=/fixture/key.pem",
        image,
      ]
    : workerd
      ? [process.execPath, "scripts/workerd/start.mjs"]
      : [process.execPath, cli, "dev"];
  child = spawn(command[0], command.slice(1), {
    env: config,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const pipe of [child.stdout, child.stderr])
    pipe.on("data", (x) => {
      logs = (logs + String(x)).slice(-12000);
    });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await call("GET", "/ping")).status === 200) {
        ready = true;
        break;
      }
    } catch {}
    if (child.exitCode !== null) break;
    await sleep(500);
  }
  assert.ok(ready, "Local HTTPS worker did not start");
}
async function stopLocal() {
  if (!workerd) {
    await terminate(child, 5000, { group: true, signalGroup: true });
    return;
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    await terminate(child, 12000, { group: true });
    assert.equal(child.exitCode, 0, "workerd shutdown: " + child.signalCode);
  }
}
try {
  if (compose) composeCommand("build");
  await start();
  // Static frontend routes share the HTTPS origin; never intercept API or DAV.
  for (const path of ["/", "/files", "/users", "/public", "/system"]) {
    const page = checked(
      await call("GET", path, { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } }),
      200,
      "SPA " + path,
    );
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.body, /id="root"/);
  }
  const pdfWorker = checked(
    await call("GET", "/pdfjs/pdf.worker.min.mjs"),
    200,
    "local PDF worker asset",
  );
  assert.match(pdfWorker.headers["content-type"], /javascript/);
  assert.ok(String(pdfWorker.body).length > 1000);
  const unknown = await call("GET", api + "/not-a-route", {
    headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
  });
  assert.ok([401, 404].includes(unknown.status), "Unknown API route must not fall back to SPA");
  assert.doesNotMatch(unknown.headers["content-type"] ?? "", /text\/html/);
  checked(
    await call("GET", "/dav/nonexistent", {
      headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
    }),
    401,
    "DAV stays worker-first",
  );

  assert.equal(
    checked(await call("GET", api + "/setup/status"), 200, "setup status").body.initialized,
    false,
  );
  checked(
    await call("POST", api + "/setup", {
      data: { username: "intruder", password },
      headers: {
        Origin: "https://other.test",
        "X-Forwarded-Host": "other.test",
        "X-Forwarded-Proto": "https",
      },
    }),
    403,
    "forged proxy origin",
  );
  const admin = cookie(
    checked(
      await call("POST", api + "/setup", { data: { username: "admin", password } }),
      201,
      "setup",
    ),
  );
  checked(
    await call("POST", api + "/setup", { data: { username: "duplicate", password } }),
    409,
    "second setup",
  );
  const user = checked(
    await call("POST", api + "/admin/users", {
      session: admin,
      data: { username: "owner", password },
    }),
    201,
    "create ordinary user",
  ).body.user;
  const guest = checked(
    await call("POST", api + "/admin/users", {
      session: admin,
      data: { username: "guest", password },
    }),
    201,
    "create guest",
  ).body.user;
  const own = cookie(
    checked(
      await call("POST", api + "/auth/login", { data: { username: "owner", password } }),
      200,
      "owner login",
    ),
  );
  const visitor = cookie(
    checked(
      await call("POST", api + "/auth/login", { data: { username: "guest", password } }),
      200,
      "guest login",
    ),
  );
  checked(await call("GET", api + "/admin/users", { session: own }), 403, "role denial");
  const root = checked(
    await call("GET", api + "/resources", { session: own }),
    200,
    "authorized roots",
  ).body.items[0];
  assert.equal(
    checked(await call("GET", api + "/resources", { session: admin }), 200, "admin global roots")
      .body.items.length,
    3,
  );
  checked(
    await call("POST", api + "/resources", {
      session: own,
      data: { parentId: root.id, name: "Docs" },
    }),
    201,
    "mkdir",
  );
  const dir = checked(
    await call("GET", api + "/resources?parentId=" + root.id, { session: own }),
    200,
    "list directory",
  ).body.items[0];
  checked(
    await call("POST", api + "/resources/upload?parentId=" + dir.id + "&name=test.txt", {
      session: own,
      data: "original",
    }),
    201,
    "REST upload",
  );
  const file = checked(
    await call("GET", api + "/resources?parentId=" + dir.id, { session: own }),
    200,
    "list file",
  ).body.items[0];
  checked(
    await call("PUT", api + "/resources/" + file.id + "/content", {
      session: own,
      data: "bad",
      headers: { "If-Match": '"stale"' },
    }),
    412,
    "stale ETag",
  );
  checked(
    await call("PUT", api + "/resources/" + file.id + "/content", {
      session: own,
      data: "bad",
      headers: { "If-Match": file.etag, "Content-Range": "bytes 0-2/8" },
    }),
    400,
    "partial upload rejected",
  );
  const credential = checked(
    await call("POST", api + "/credentials", {
      session: own,
      data: { label: "test-client", scope: "/", permission: "write" },
    }),
    201,
    "mint DAV credential",
  ).body.credential;
  const basic = "owner:" + credential.secret;
  assert.equal(
    checked(await call("GET", "/dav/Docs/test.txt", { basic }), 200, "DAV sees REST upload").body,
    "original",
  );
  const options = checked(await call("OPTIONS", "/dav/", { basic }), 200, "DAV capability");
  assert.equal(options.headers.dav, "1, 2");
  const changes = async (cursor) => {
    const params = new URLSearchParams({ path: "/" });
    if (cursor) params.set("cursor", cursor);
    return checked(await call("GET", "/api/sync/changes?" + params, { basic }), 200, "sync changes")
      .body;
  };
  const beforeCopy = (await changes()).nextCursor;
  assert.ok(beforeCopy);
  {
    checked(
      await call("PROPFIND", "/dav/Docs/", { basic, headers: { Depth: "1" } }),
      207,
      "DAV listing",
    );
    const file = "/dav/Docs/test.txt",
      copy = "/dav/Docs/copy.txt",
      moved = "/dav/Docs/moved.txt";
    const external = await call("COPY", file, {
      basic,
      headers: { Destination: "https://other.test" + copy, "X-Forwarded-Host": "other.test" },
    });
    checked(external, 400, "reject external Destination");
    checked(
      await call("COPY", file, { basic, headers: { Destination: origin + copy } }),
      201,
      "DAV copy",
    );
    checked(
      await call("MOVE", copy, { basic, headers: { Destination: origin + moved } }),
      201,
      "DAV move",
    );
    assert.equal((await call("GET", moved, { basic })).body, "original");
    checked(await call("DELETE", moved, { basic }), 204, "clean up moved copy");
  }
  const lockBody =
    '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>urn:fixture:finder</D:href></D:owner></D:lockinfo>';
  const lock = checked(
    await call("LOCK", "/dav/Docs/test.txt", {
      basic,
      data: lockBody,
      headers: { "Content-Type": "application/xml", Depth: "0", Timeout: "Second-60" },
    }),
    200,
    "create native-style file lock",
  );
  const token = lock.headers["lock-token"];
  assert.ok(token);
  assert.match(lock.body, /urn:fixture:finder/);
  checked(
    await call("PUT", api + "/resources/" + file.id + "/content", {
      session: own,
      data: "blocked",
      headers: { "If-Match": file.etag },
    }),
    423,
    "web cannot bypass DAV device lock",
  );
  checked(await call("DELETE", "/dav/Docs/test.txt", { basic }), 423, "DAV must submit token");
  const renewed = checked(
    await call("LOCK", "/dav/Docs/test.txt", {
      basic,
      headers: { If: "(" + token + ")", Timeout: "Second-90" },
    }),
    200,
    "refresh lock",
  );
  assert.equal(renewed.headers["lock-token"], undefined);
  checked(
    await call("UNLOCK", "/dav/Docs/test.txt", { basic, headers: { "Lock-Token": token } }),
    204,
    "unlock",
  );
  assert.equal(
    checked(await call("GET", "/dav/Docs/test.txt", { basic }), 200, "locked content preserved")
      .body,
    "original",
  );
  checked(await call("PUT", "/dav/Docs/from-dav.txt", { basic, data: "DAV" }), 201, "DAV upload");
  assert.ok(
    checked(
      await call("GET", api + "/resources?parentId=" + dir.id, { session: own }),
      200,
      "REST sees DAV upload",
    ).body.items.some((f) => f.name === "from-dav.txt"),
  );
  assert.deepEqual(
    checked(
      await call("GET", api + "/resources/categories", { session: own }),
      200,
      "owner global categories",
    ).body.counts,
    { images: 0, videos: 0, documents: 2, other: 0 },
  );
  assert.equal(
    checked(
      await call("GET", api + "/resources/categories", { session: visitor }),
      200,
      "unauthorized categories",
    ).body.counts.documents,
    0,
  );
  const grant = checked(
    await call("POST", api + "/admin/users/" + guest.id + "/grants", {
      session: admin,
      data: { resourceId: dir.id, permission: "read" },
    }),
    201,
    "grant",
  ).body.grant;
  // A 1x1 PNG, outside the granted directory. Text files use the normal download path.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  checked(await call("PUT", "/dav/pixel.png", { basic, data: png }), 201, "preview fixture");
  const photo = checked(
    await call("GET", api + "/resources?parentId=" + root.id, { session: own }),
    200,
    "preview metadata",
  ).body.items.find((r) => r.name === "pixel.png");
  assert.ok(photo?.etag);
  https.globalAgent.destroy();
  if (!compose) await stopLocal();
  await start({ restart: true });
  assert.equal(
    checked(await call("GET", "/dav/Docs/test.txt", { basic }), 200, "persistent DAV file").body,
    "original",
  );
  assert.equal(
    checked(
      await call("GET", "/dav/Docs/test.txt", { basic, headers: { Range: "bytes=1-3" } }),
      206,
      "persistent range",
    ).body,
    "rig",
  );

  // Concurrency conflict: conditional concurrent overwrites keep exactly one complete winner.
  const currentTest = checked(
    await call("GET", "/dav/Docs/test.txt", { basic }),
    200,
    "read before concurrency test",
  );
  const conflictEtag = String(currentTest.headers.etag);
  const [overwriteA, overwriteB] = await Promise.all([
    call("PUT", "/dav/Docs/test.txt", {
      basic,
      data: "concurrent-winner-one",
      headers: { "If-Match": conflictEtag },
    }),
    call("PUT", "/dav/Docs/test.txt", {
      basic,
      data: "concurrent-winner-two-longer",
      headers: { "If-Match": conflictEtag },
    }),
  ]);
  assert.deepEqual(
    [overwriteA.status, overwriteB.status].sort(),
    [204, 412],
    "concurrent conflict",
  );
  const conflictWinner =
    overwriteA.status === 204 ? "concurrent-winner-one" : "concurrent-winner-two-longer";
  assert.equal(
    checked(await call("GET", "/dav/Docs/test.txt", { basic }), 200, "winner complete").body,
    conflictWinner,
  );

  // Client stream interruption: an aborted large upload must keep the committed file intact.
  {
    const intactBefore = checked(
      await call("GET", "/dav/Docs/test.txt", { basic }),
      200,
      "before aborted upload",
    );
    await new Promise((resolveAbort) => {
      const req = https.request(
        origin + "/dav/Docs/test.txt",
        {
          method: "PUT",
          rejectUnauthorized: false,
          headers: {
            Authorization: basic,
            "Content-Length": String(4 * 1024 * 1024),
          },
        },
        () => resolveAbort(),
      );
      req.on("error", () => resolveAbort());
      req.write(Buffer.alloc(512 * 1024, 0x41));
      setTimeout(() => {
        req.destroy();
        resolveAbort();
      }, 40);
    });
    await sleep(250);
    const intactAfter = checked(
      await call("GET", "/dav/Docs/test.txt", { basic }),
      200,
      "after aborted upload",
    );
    assert.equal(intactAfter.headers.etag, intactBefore.headers.etag, "aborted upload ETag");
    assert.equal(intactAfter.body, intactBefore.body, "aborted upload preserves bytes");
  }
  checked(
    await call("PUT", "/dav/Docs/test.txt", { basic, data: "original" }),
    204,
    "restore fixture content",
  );

  const delta = await changes(beforeCopy);
  assert.equal(delta.hasMore, false);
  assert.ok(delta.nextCursor);
  const history = delta.changes.filter((e) =>
    ["/Docs/copy.txt", "/Docs/moved.txt"].includes(e.path),
  );
  assert.deepEqual(
    history.map((e) => [e.path, e.deleted]),
    [
      ["/Docs/copy.txt", false],
      ["/Docs/copy.txt", true],
      ["/Docs/moved.txt", false],
      ["/Docs/moved.txt", true],
    ],
  );
  assert.ok(history[0].resourceId);
  assert.notEqual(history[0].resourceId, file.id);
  assert.ok(history.every((e) => e.resourceId === history[0].resourceId));
  assert.deepEqual(await changes(delta.nextCursor), {
    changes: [],
    nextCursor: delta.nextCursor,
    hasMore: false,
  });
  const previewPath = api + "/resources/" + photo.id + "/content?preview=1";
  const preview = checked(
    await call("GET", previewPath, {
      session: own,
      headers: { "If-Match": photo.etag, Range: "bytes=1-3" },
    }),
    206,
    "pinned preview after restart",
  );
  assert.equal(preview.body, "PNG");
  assert.equal(preview.headers["content-range"], "bytes 1-3/" + png.length);
  assert.equal(preview.headers["content-disposition"], "inline");
  checked(
    await call("GET", previewPath, { session: own, headers: { "If-Match": '"stale"' } }),
    412,
    "reject stale preview",
  );
  checked(
    await call("GET", previewPath, { session: visitor }),
    404,
    "grant excludes private preview",
  );
  checked(await call("DELETE", "/dav/pixel.png", { basic }), 204, "remove preview fixture");
  assert.equal(
    checked(
      await call("GET", api + "/resources/categories", { session: visitor }),
      200,
      "granted global categories",
    ).body.counts.documents,
    2,
  );
  const categoryPage = checked(
    await call("GET", api + "/resources/categories/documents?limit=1", { session: visitor }),
    200,
    "granted category page",
  ).body;
  assert.equal(categoryPage.directory, null);
  assert.deepEqual(categoryPage.breadcrumbs, []);
  assert.equal(categoryPage.items.length, 1);
  assert.equal(categoryPage.items[0].permission, "read");
  assert.ok(["/test.txt", "/from-dav.txt"].includes(categoryPage.items[0].path));
  assert.ok(categoryPage.nextCursor);
  const categoryNext = checked(
    await call(
      "GET",
      api + "/resources/categories/documents?limit=1&cursor=" + categoryPage.nextCursor,
      { session: visitor },
    ),
    200,
    "category next page",
  ).body;
  assert.notEqual(categoryPage.items[0].id, categoryNext.items[0].id);
  checked(
    await call("GET", api + "/resources/categories/images?cursor=" + categoryPage.nextCursor, {
      session: visitor,
    }),
    400,
    "cross-category cursor rejected",
  );
  checked(
    await call("GET", api + "/resources/" + file.id + "/content", { session: visitor }),
    200,
    "granted read",
  );
  const unsupportedPreview = checked(
    await call("GET", api + "/resources/" + file.id + "/content?preview=1", { session: visitor }),
    415,
    "preview rejects unverified text media",
  );
  assert.equal(unsupportedPreview.body.code, "preview_unsupported");
  checked(
    await call("POST", api + "/resources", {
      session: visitor,
      data: { parentId: dir.id, name: "forbidden" },
    }),
    403,
    "read-only grant",
  );
  checked(
    await call("DELETE", api + "/admin/users/" + guest.id + "/grants/" + grant.id, {
      session: admin,
    }),
    204,
    "revoke grant",
  );
  checked(
    await call("GET", api + "/resources/" + file.id, { session: visitor }),
    404,
    "revoked view",
  );
  assert.equal(
    checked(
      await call("GET", api + "/resources/categories", { session: visitor }),
      200,
      "revoked category counts",
    ).body.counts.documents,
    0,
  );
  assert.deepEqual(
    checked(
      await call("GET", api + "/resources/categories/documents", { session: visitor }),
      200,
      "revoked category listing",
    ).body.items,
    [],
  );
  checked(
    await call("PATCH", api + "/admin/users/" + user.id + "/quota", {
      session: admin,
      data: { quotaBytes: 11 },
    }),
    200,
    "set quota",
  );
  checked(await call("PUT", "/dav/Docs/too-big.txt", { basic, data: "x" }), 507, "DAV quota");
  checked(
    await call("POST", api + "/resources/upload?parentId=" + dir.id + "&name=too-big.txt", {
      session: own,
      data: "x",
    }),
    507,
    "REST quota",
  );
  assert.equal(
    checked(await call("GET", api + "/usage", { session: own }), 200, "logical usage").body.usage
      .usedBytes,
    11,
  );
  assert.equal(
    checked(
      await call("GET", api + "/admin/system/status", { session: admin }),
      200,
      "system health",
    ).body.status,
    "ok",
  );
  assert.ok(
    checked(
      await call("GET", api + "/admin/audit", { session: admin }),
      200,
      "audit",
    ).body.events.some((e) => e.kind === "grant.revoked"),
  );
  const publicFile = checked(
    await call("POST", api + "/admin/public-files", {
      session: admin,
      data: { resourceId: file.id },
    }),
    201,
    "publish public file",
  ).body.publicFile;
  const publicPage = checked(await call("GET", api + "/public/files"), 200, "public list");
  assert.equal(publicPage.headers["access-control-allow-origin"], "*");
  assert.ok(publicPage.body.files.some((f) => f.id === publicFile.id));
  const publicContent = checked(await call("GET", publicFile.contentUrl), 200, "public content");
  assert.equal(publicContent.body, "original");
  checked(
    await call("DELETE", api + "/admin/public-files/" + publicFile.id, { session: admin }),
    204,
    "unpublish public file",
  );
  checked(await call("GET", publicFile.contentUrl), 404, "revoked public file");
  const publicFolder = checked(
    await call("POST", api + "/admin/public-files", {
      session: admin,
      data: { resourceId: dir.id },
    }),
    201,
    "publish public folder",
  ).body.publicFile;
  assert.equal(publicFolder.kind, "directory");
  const publicEntries = checked(
    await call("GET", publicFolder.entriesUrl),
    200,
    "public folder entries",
  );
  assert.equal(publicEntries.headers["access-control-allow-origin"], "*");
  assert.ok(publicEntries.body.items.some((item) => item.name === "test.txt"));
  const publicNested = checked(
    await call("GET", api + "/public/files/" + publicFolder.id + "/content?path=%2Ftest.txt"),
    200,
    "public folder nested content",
  );
  assert.equal(publicNested.body, "original");
  checked(
    await call("DELETE", api + "/admin/public-files/" + publicFolder.id, { session: admin }),
    204,
    "unpublish public folder",
  );
  checked(await call("GET", publicFolder.entriesUrl), 404, "revoked public folder");
  // Lift the quota so the cleanup fixture can be staged and deleted.
  checked(
    await call("PATCH", api + "/admin/users/" + user.id + "/quota", {
      session: admin,
      data: { quotaBytes: null },
    }),
    200,
    "lift quota for cleanup fixture",
  );
  // Seed an unreferenced object for the shared scheduled/maintenance cleanup check.
  checked(
    await call("PUT", "/dav/maintenance-temp.txt", { basic, data: "temporary cleanup object" }),
    201,
    "seed cleanup object",
  );
  checked(
    await call("DELETE", "/dav/maintenance-temp.txt", { basic }),
    204,
    "delete cleanup object",
  );
  checked(
    await call("DELETE", api + "/credentials/" + credential.id, { session: own }),
    204,
    "revoke credential",
  );
  checked(await call("GET", "/dav/Docs/test.txt", { basic }), 401, "revoked DAV credential");
  checked(await call("POST", api + "/auth/logout", { session: own }), 204, "logout");
  checked(await call("GET", api + "/auth/me", { session: own }), 401, "revoked web session");

  // Shared maintenance entrypoint (same implementation as the scheduled handler):
  // first pass marks the unreferenced object, second pass retires and deletes it,
  // and the future cleanup time also expires old sessions/rate-limit rows.
  const maintenanceNow = Date.now();
  const maintenanceAdmin = cookie(
    checked(
      await call("POST", api + "/auth/login", { data: { username: "admin", password } }),
      200,
      "maintenance admin login",
    ),
  );
  const maintenanceFirst = checked(
    await call("POST", api + "/admin/system/maintenance", {
      session: maintenanceAdmin,
      data: { asOf: new Date(maintenanceNow + 25 * 60 * 60 * 1000).toISOString() },
    }),
    200,
    "maintenance observation pass",
  ).body;
  assert.equal(maintenanceFirst.collected, 0, "first cleanup pass only observes");
  checked(
    await call("GET", api + "/auth/me", { session: maintenanceAdmin }),
    401,
    "future maintenance expires old session",
  );
  const maintenanceAdmin2 = cookie(
    checked(
      await call("POST", api + "/auth/login", { data: { username: "admin", password } }),
      200,
      "maintenance admin relogin",
    ),
  );
  const maintenanceSecond = checked(
    await call("POST", api + "/admin/system/maintenance", {
      session: maintenanceAdmin2,
      data: { asOf: new Date(maintenanceNow + 50 * 60 * 60 * 1000).toISOString() },
    }),
    200,
    "maintenance retirement pass",
  ).body;
  assert.ok(maintenanceSecond.collected >= 1, "second cleanup pass collects retired object");
  const maintenanceAdmin3 = cookie(
    checked(
      await call("POST", api + "/auth/login", { data: { username: "admin", password } }),
      200,
      "maintenance audit login",
    ),
  );
  assert.ok(
    checked(
      await call("GET", api + "/admin/audit", { session: maintenanceAdmin3 }),
      200,
      "maintenance audit",
    ).body.events.some((e) => e.kind === "system.maintenance_run"),
    "maintenance audit event",
  );
  if (!compose && workerd && !process.env.DAVORA_TEST_WORKERD_IMAGE) {
    await stopLocal();
    const output = ".cloudflare/output/v1/workers/default";
    const root = join(state, output);
    const configPath = "worker.config.json";
    const worker = JSON.parse(await readFile(join(output, configPath), "utf8"));
    assert.deepEqual(worker.triggers, [{ type: "scheduled", schedule: "0 3 * * *" }]);
    delete worker.triggers;
    delete worker.assets;
    await mkdir(join(root, "bundle"), { recursive: true });
    await writeFile(join(root, configPath), JSON.stringify(worker));
    await cp("scripts/workerd/bindings-test.mjs", join(root, "bundle/index.js"));
    execFileSync(
      "node_modules/.bin/workerd",
      [
        "test",
        "-s",
        "http=127.0.0.1:0",
        "--experimental",
        "--data-dir",
        config.DAVORA_WORKERD_DATA,
        state,
      ],
      { env: {}, stdio: "inherit" },
    );
  }
  console.log(
    "PASS: nine migrations; restart, incremental sync, pinned preview, concurrent conflict, interrupted upload, scheduled cleanup, real HTTPS setup, roles, REST/DAV CRUD, Class 2 locking, grants, public files, ETags, partial-write protection, quota, audit and revocation.",
  );
} catch (error) {
  console.error("Local HTTPS verification failed", error.message);
  if (compose) {
    try {
      composeCommand("logs", "--tail=100");
    } catch (logError) {
      console.error(logError.message);
    }
  } else console.error(logs);
  process.exitCode = 1;
} finally {
  try {
    if (compose) composeCommand("down", "-v");
    else await stopLocal();
  } catch (error) {
    console.error("HTTPS test shutdown failed", error);
    process.exitCode = 1;
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}
