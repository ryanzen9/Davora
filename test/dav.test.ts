import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { collectObjects } from "../src/dav/gc.ts";
import { Store } from "../src/dav/store.ts";
import { secretHash } from "../src/auth/credentials.ts";

const token = "dv_" + "a".repeat(64);
const bobToken = "dv_" + "b".repeat(64);
const readToken = "dv_" + "c".repeat(64);
const scopeToken = "dv_" + "d".repeat(64);
const basic = (username: string, secret: string) => "Basic " + btoa(username + ":" + secret);
const prop = (n: string) => "<D:" + n + "/>";

it("WebDAV operations against isolated D1/R2", async (t) => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('a','alice'),('b','bob')"),
      ...(await Promise.all(
        [
          ["a1", "a", token, "/", "write"],
          ["b1", "b", bobToken, "/", "write"],
          ["a2", "a", readToken, "/", "read"],
          ["a3", "a", scopeToken, "/docs", "write"],
        ].map(async ([id, user, key, scope, permission]) =>
          env.DB.prepare(
            "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES (?,?,?, ?,?,?)",
          ).bind(id, user, id, await secretHash(key), scope, permission),
        ),
      )),
    ]);
    const req = (
      method: string,
      path: string,
      body?: string,
      headers: Record<string, string> = {},
      auth = basic("alice", token),
      bindings = env,
    ) =>
      app.request(
        "https://davora.test/dav" + path,
        { method, headers: { Authorization: auth, ...headers }, body },
        bindings,
      );
    const expect = async (p: Promise<Response> | Response, status: number) => {
      const r = await p;
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const file = "/docs/%E6%96%87%E4%BB%B6%20%26%20test.txt";
    await t.test("OPTIONS, collections, PROPFIND, UTF-8 and malformed XML", async () => {
      const opts = await expect(req("OPTIONS", "/"), 200);
      assert.match(opts.headers.get("Allow")!, /PROPFIND/);
      assert.equal(opts.headers.get("DAV"), "1, 2");
      const readonly = await expect(
        req("OPTIONS", "/", undefined, {}, basic("alice", readToken)),
        200,
      );
      assert.equal(readonly.headers.get("DAV"), "1");
      assert.doesNotMatch(readonly.headers.get("Allow")!, /(?:LOCK|PUT|DELETE)/);
      await expect(req("MKCOL", "/missing/child"), 409);
      await expect(req("MKCOL", "/docs"), 201);
      await expect(req("MKCOL", "/docs/nested"), 201);
      await expect(req("MKCOL", "/docs/nested"), 405);
      await expect(req("MKCOL", "/docs/body", "unexpected"), 415);
      await expect(req("PUT", file, "hello world", { "Content-Type": "text/plain" }), 201);
      const listing = await (
        await expect(req("PROPFIND", "/docs/", undefined, { Depth: "1" }), 207)
      ).text();
      assert.match(listing, /\/dav\/docs\/%E6%96%87%E4%BB%B6%20%26%20test.txt/);
      assert.match(listing, /文件 &amp; test.txt/);
      assert.match(listing, /\/dav\/docs\/nested\//);
      assert.doesNotMatch(
        await (await expect(req("PROPFIND", "/docs/", undefined, { Depth: "0" }), 207)).text(),
        /nested/,
      );
      const selected = await (
        await expect(
          req(
            "PROPFIND",
            file,
            `<D:propfind xmlns:D="DAV:"><D:prop>${prop("getetag")}${prop("unknown")}</D:prop></D:propfind>`,
            { Depth: "0" },
          ),
          207,
        )
      ).text();
      assert.match(selected, /200 OK/);
      assert.match(selected, /404 Not Found/);
      const included = await (
        await expect(
          req(
            "PROPFIND",
            file,
            '<D:propfind xmlns:D="DAV:"><D:allprop/><D:include><D:unknown/></D:include></D:propfind>',
            { Depth: "0" },
          ),
          207,
        )
      ).text();
      assert.match(included, /404 Not Found/);
      await expect(req("PROPFIND", "/docs", undefined, { Depth: "infinity" }), 403);
      await expect(req("PROPFIND", "/docs", undefined, { Depth: "3" }), 400);
      await expect(
        req(
          "PROPFIND",
          "/docs",
          "<!DOCTYPE a [<!ENTITY x SYSTEM 'file:///etc/passwd'>]><a>&x;</a>",
          { Depth: "0" },
        ),
        400,
      );
    });
    let oldEtag = "";
    await t.test(
      "GET, HEAD and byte ranges, conditional requests, immutable overwrite",
      async () => {
        const get = await expect(req("GET", file), 200);
        oldEtag = get.headers.get("ETag")!;
        assert.equal(await get.text(), "hello world");
        const head = await expect(req("HEAD", file), 200);
        assert.equal(head.headers.get("Content-Length"), "11");
        assert.equal(await head.text(), "");
        assert.equal(head.headers.get("Content-Disposition"), "attachment");
        const range = await expect(req("GET", file, undefined, { Range: "bytes=6-10" }), 206);
        assert.equal(await range.text(), "world");
        assert.equal(range.headers.get("Content-Range"), "bytes 6-10/11");
        assert.equal(
          await (await expect(req("GET", file, undefined, { Range: "bytes=-5" }), 206)).text(),
          "world",
        );
        await expect(req("GET", file, undefined, { Range: "bytes=100-" }), 416);
        await expect(req("GET", file, undefined, { "If-None-Match": oldEtag }), 304);
        await expect(req("PUT", file, "new", { "If-Match": oldEtag }), 204);
        await expect(req("PUT", file, "stale", { "If-Match": oldEtag }), 412);
        const next = await expect(req("GET", file), 200);
        assert.equal(await next.text(), "new");
        assert.notEqual(next.headers.get("ETag"), oldEtag);
        await expect(req("PUT", file, "overwrite", { "If-None-Match": "*" }), 412);
        const failEnv = {
          ...env,
          FILES: {
            put: async () => {
              throw new Error("simulated write failure");
            },
          } as unknown as R2Bucket,
        };
        await expect(req("PUT", file, "broken", {}, basic("alice", token), failEnv), 503);
        assert.equal(await (await expect(req("GET", file), 200)).text(), "new");
      },
    );
    await t.test("PROPPATCH uses atomic property updates", async () => {
      const patch = (inner: string) =>
        `<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:test"><D:set><D:prop>${inner}</D:prop></D:set></D:propertyupdate>`;
      const show = (inner: string) =>
        `<D:propfind xmlns:D="DAV:" xmlns:X="urn:test"><D:prop>${inner}</D:prop></D:propfind>`;
      const applied = await (
        await expect(
          req(
            "PROPPATCH",
            file,
            patch("<D:displayname>Friendly &amp; safe</D:displayname><X:note>hello</X:note>"),
          ),
          207,
        )
      ).text();
      assert.match(applied, /200 OK/);
      const rollback = await (
        await expect(
          req("PROPPATCH", file, patch("<X:note>changed</X:note><D:getetag>bad</D:getetag>")),
          207,
        )
      ).text();
      assert.match(rollback, /403 Forbidden/);
      assert.match(rollback, /424 Failed Dependency/);
      const props = await (
        await expect(req("PROPFIND", file, show("<X:note/><D:displayname/>"), { Depth: "0" }), 207)
      ).text();
      assert.match(props, /hello/);
      assert.match(props, /Friendly &amp; safe/);
      assert.doesNotMatch(props, /changed/);
      await expect(
        req(
          "PROPPATCH",
          file,
          '<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:test"><D:remove><D:prop><X:note/></D:prop></D:remove></D:propertyupdate>',
        ),
        207,
      );
      assert.match(
        await (await expect(req("PROPFIND", file, show("<X:note/>"), { Depth: "0" }), 207)).text(),
        /404 Not Found/,
      );
    });
    await t.test(
      "COPY and MOVE preserve bytes and stable moved IDs without scope leakage",
      async () => {
        await expect(
          req("COPY", "/docs", undefined, { Destination: "/dav/copy", Depth: "infinity" }),
          201,
        );
        const copyFile = file.replace("/docs", "/copy");
        assert.equal(await (await expect(req("GET", copyFile), 200)).text(), "new");
        await expect(
          req("COPY", "/docs", undefined, { Destination: "/dav/copy", Overwrite: "F" }),
          412,
        );
        await expect(
          req("COPY", "/docs", undefined, { Destination: "/dav/shallow", Depth: "0" }),
          201,
        );
        await expect(req("GET", file.replace("/docs", "/shallow")), 404);
        const before = await new Store(env.DB, "a").get("/copy");
        await expect(req("MOVE", "/copy", undefined, { Destination: "/dav/moved" }), 201);
        const after = await new Store(env.DB, "a").get("/moved");
        assert.equal(before?.id, after?.id);
        await expect(req("GET", copyFile), 404);
        assert.equal(
          await (await expect(req("GET", file.replace("/docs", "/moved")), 200)).text(),
          "new",
        );
        await expect(req("MOVE", "/moved", undefined, { Destination: "/dav/moved/child" }), 403);
        await expect(req("MOVE", file, undefined, { Destination: "/dav/missing/child" }), 409);
        await expect(
          req("COPY", file, undefined, { Destination: "https://other.test/dav/foo" }),
          400,
        );
        await expect(
          req("COPY", file, undefined, { Destination: "/dav/outside" }, basic("alice", scopeToken)),
          403,
        );
        await expect(req("PUT", file, "bad", {}, basic("alice", readToken)), 403);
        await expect(req("GET", file, undefined, {}, basic("bob", bobToken)), 404);
        await expect(req("DELETE", "/moved"), 204);
        await expect(req("GET", file.replace("/docs", "/moved")), 404);
        assert.equal(await (await expect(req("GET", file), 200)).text(), "new");
        await expect(req("DELETE", "/"), 403);
      },
    );
    await t.test(
      "recursive overwrite and concurrent writers preserve complete file versions",
      async () => {
        await expect(req("MKCOL", "/bulk"), 201);
        for (let i = 0; i < 10; i++) await expect(req("PUT", "/bulk/" + i, "value " + i), 201);
        await expect(req("MKCOL", "/bulk-destination"), 201);
        await expect(req("PUT", "/bulk-destination/stale", "obsolete"), 201);
        await expect(
          req("COPY", "/bulk", undefined, { Destination: "/dav/bulk-destination" }),
          204,
        );
        await expect(req("GET", "/bulk-destination/stale"), 404);
        for (let i = 0; i < 10; i++)
          assert.equal(
            await (await expect(req("GET", "/bulk-destination/" + i), 200)).text(),
            "value " + i,
          );
        await expect(
          req("MOVE", "/bulk", undefined, { Destination: "/dav/bulk-destination" }),
          204,
        );
        assert.equal(
          await (await expect(req("GET", "/bulk-destination/9"), 200)).text(),
          "value 9",
        );
        await expect(req("GET", "/bulk/9"), 404);
        const current = (await expect(req("GET", file), 200)).headers.get("ETag")!;
        const changes = await Promise.all([
          req("PUT", file, "writer-a", { "If-Match": current }),
          req("PUT", file, "writer-b", { "If-Match": current }, basic("alice", scopeToken)),
        ]);
        assert.equal(changes.filter((r) => r.status === 204).length, 1);
        assert.ok(changes.some((r) => r.status === 412));
        assert.match(await (await expect(req("GET", file), 200)).text(), /^writer-[ab]$/);
        await expect(req("DELETE", "/bulk-destination", undefined, { Depth: "0" }), 400);
        await expect(req("DELETE", "/bulk-destination"), 204);
      },
    );
    await t.test(
      "XML dead properties preserve namespaces, attributes and mixed content",
      async () => {
        const patch =
          '<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:x" xmlns:Y="urn:y" xml:lang="en"><D:set><D:prop><X:meta Y:flag="&quot;&amp;">before<Y:child>safe &lt;tag&gt;</Y:child>after</X:meta></D:prop></D:set></D:propertyupdate>';
        const result = await expect(req("PROPPATCH", file, patch), 207);
        assert.match(await result.text(), /200 OK/);
        const find =
          '<D:propfind xmlns:D="DAV:" xmlns:X="urn:x"><D:prop><X:meta/></D:prop></D:propfind>';
        const resultXml = await (
          await expect(req("PROPFIND", file, find, { Depth: "0" }), 207)
        ).text();
        assert.match(
          resultXml,
          /<X:meta[^>]*xmlns:X="urn:x"[^>]*xmlns:Y="urn:y"[^>]*Y:flag="&quot;&amp;"[^>]*xml:lang="en">before<Y:child[^>]*>safe &lt;tag&gt;<\/Y:child>after<\/X:meta>/,
        );
        const props = await (
          await expect(
            req("PROPFIND", file, '<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>', {
              Depth: "0",
            }),
            207,
          )
        ).text();
        assert.match(props, /urn:x/);
        assert.doesNotMatch(props, /before|after|safe &lt;tag/);
        const whitespace =
          '<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:x"><D:set><D:prop><X:space value="a&#9;b&#10;c&#13;d">left&#13;right</X:space></D:prop></D:set></D:propertyupdate>';
        await expect(req("PROPPATCH", file, whitespace), 207);
        const whitespaceFind =
          '<D:propfind xmlns:D="DAV:" xmlns:X="urn:x"><D:prop><X:space/></D:prop></D:propfind>';
        const serialized = await (
          await expect(req("PROPFIND", file, whitespaceFind, { Depth: "0" }), 207)
        ).text();
        assert.match(serialized, /value="a&#9;b&#10;c&#13;d"/);
        assert.match(serialized, /left&#13;right/);
      },
    );
    await t.test(
      "Class 2 directory locks, owner metadata, conditional and namespace operations",
      async () => {
        const doc =
          '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner xmlns:X="urn:owner" X:note="a&#9;b&#10;c&#13;d"><D:href>urn:fixture:mac</D:href></D:owner></D:lockinfo>';
        await expect(req("MKCOL", "/lock-suite"), 201);
        await expect(req("PUT", "/lock-suite/file.txt", "original"), 201);
        const one = await expect(req("LOCK", "/lock-suite/file.txt", doc, { Depth: "0" }), 200);
        const oneToken = one.headers.get("Lock-Token")!;
        const parentConflict = await expect(
          req("LOCK", "/lock-suite", doc, { Depth: "infinity" }),
          207,
        );
        const conflictXml = await parentConflict.text();
        assert.match(conflictXml, /423 Locked/);
        assert.match(conflictXml, /424 Failed Dependency/);
        await expect(
          req("UNLOCK", "/lock-suite/file.txt", undefined, { "Lock-Token": oneToken }),
          204,
        );
        const lock = await expect(
          req("LOCK", "/lock-suite", doc, { Depth: "infinity", Timeout: "Infinite, Second-45" }),
          200,
        );
        const lockToken = lock.headers.get("Lock-Token")!;
        assert.equal(lock.headers.get("Timeout"), "Second-3600");
        const lockInfo = await lock.text();
        assert.match(lockInfo, /urn:fixture:mac/);
        assert.match(lockInfo, /X:note="a&#9;b&#10;c&#13;d"/);
        assert.match(lockInfo, /<D:lockroot><D:href>\/dav\/lock-suite\/<\/D:href>/);
        const tagged = { If: "<https://davora.test/dav/lock-suite/> (" + lockToken + ")" };
        const refresh = await expect(
          req("LOCK", "/lock-suite/file.txt", undefined, {
            ...tagged,
            Depth: "1",
            Timeout: "Second-45, Infinite",
          }),
          200,
        );
        assert.equal(refresh.headers.get("Lock-Token"), null);
        assert.equal(refresh.headers.get("Timeout"), "Second-45");
        assert.match(await refresh.text(), /urn:fixture:mac/);
        const blocked = await expect(req("DELETE", "/lock-suite/file.txt", undefined), 423);
        assert.match(await blocked.text(), /lock-token-submitted/);
        await expect(req("MKCOL", "/lock-suite/new", undefined, tagged), 201);
        await expect(req("PUT", "/lock-suite/tmp.txt", "updated", tagged), 201);
        await expect(
          req("MOVE", "/lock-suite/tmp.txt", undefined, {
            ...tagged,
            Destination: "/dav/lock-suite/file.txt",
            Overwrite: "T",
          }),
          204,
        );
        assert.equal(
          await (await expect(req("GET", "/lock-suite/file.txt"), 200)).text(),
          "updated",
        );
        await expect(
          req("COPY", "/lock-suite/file.txt", undefined, {
            Destination: "/dav/lock-suite/copy.txt",
          }),
          423,
        );
        await expect(
          req("COPY", "/lock-suite/file.txt", undefined, {
            ...tagged,
            Destination: "/dav/lock-suite/copy.txt",
          }),
          201,
        );
        await expect(req("DELETE", "/lock-suite/copy.txt", undefined, tagged), 204);
        await expect(
          req("PUT", "/lock-suite/file.txt", "not allowed", {
            ...tagged,
            "If-Match": '"invalid,*,tag"',
          }),
          412,
        );
        await expect(
          req("PUT", "/lock-suite/file.txt", "not allowed", { ...tagged, "If-Match": '*, "x"' }),
          400,
        );
        await expect(
          req("PUT", "/lock-suite/file.txt", "blocked", tagged, basic("alice", readToken)),
          403,
        );
        await expect(
          req("UNLOCK", "/lock-suite/file.txt", undefined, { "Lock-Token": lockToken }),
          204,
        );
        await expect(req("DELETE", "/lock-suite"), 204);
      },
    );
    await t.test("exclusive locks, refresh, token enforcement, and unlock", async () => {
      const doc =
        '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>';
      const locked = await expect(
        req("LOCK", file, doc, { Depth: "0", Timeout: "Second-300" }),
        200,
      );
      const lockToken = locked.headers.get("Lock-Token")!;
      await expect(req("PUT", file, "blocked"), 423);
      await expect(req("PUT", file, "blocked", { If: "(Not " + lockToken + ")" }), 412);
      await expect(
        req("PUT", file, "blocked", { If: "(" + lockToken + ")" }, basic("alice", scopeToken)),
        423,
      );
      await expect(req("LOCK", file, undefined, { If: "(" + lockToken + ")" }), 200);
      await expect(req("PUT", file, "locked", { If: "(" + lockToken + ")" }), 204);
      await expect(
        req("UNLOCK", file, undefined, { "Lock-Token": lockToken }, basic("alice", scopeToken)),
        409,
      );
      await expect(req("UNLOCK", file, undefined, { "Lock-Token": lockToken }), 204);
      await expect(req("PUT", file, "unlocked"), 204);
      const empty = await expect(req("LOCK", "/docs/new", doc, { Depth: "0" }), 201);
      assert.equal(await (await expect(req("GET", "/docs/new"), 200)).text(), "");
      await expect(
        req("UNLOCK", "/docs/new", undefined, { "Lock-Token": empty.headers.get("Lock-Token")! }),
        204,
      );
      await expect(req("DELETE", "/docs"), 204);
      await expect(req("PROPFIND", "/docs", undefined, { Depth: "0" }), 404);
    });
    await t.test(
      "garbage collection only retires confirmed unreferenced staged objects",
      async () => {
        await expect(req("PUT", "/live", "live data"), 201);
        const store = new Store(env.DB, "a");
        const live = (await store.get("/live"))!;
        const orphan = "a/garbage-fixture";
        await store.stage(orphan);
        await env.FILES.put(orphan, "orphan");
        const day = 24 * 60 * 60 * 1000;
        const date = Date.now() + 2 * day;
        await collectObjects(env.DB, env.FILES, date);
        assert.ok(await env.FILES.head(orphan));
        await collectObjects(env.DB, env.FILES, date + day + 1000);
        assert.equal(await env.FILES.head(orphan), null);
        assert.ok(await env.FILES.head(live.object_key!));
        const revision = await store.revision();
        const root = (await store.get("/"))!;
        const late = store.resource("/late", root, "file");
        late.object_key = orphan;
        await assert.rejects(
          store.commit(revision, [store.insert(late)], "late-publication", orphan),
          { status: 503 },
        );
        assert.equal(await store.get("/late"), null);
        await expect(req("GET", "/live"), 200);
      },
    );
    await t.test("reconciles a lost D1 commit response without replay", async () => {
      const real = env.DB;
      let lost = false;
      const proxy = new Proxy(real, {
        get(target, property) {
          if (property === "batch")
            return async (statements: D1PreparedStatement[]) => {
              const result = await target.batch(statements);
              if (!lost) {
                lost = true;
                throw new Error("response lost after commit");
              }
              return result;
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const store = new Store(proxy, "a");
      const revision = await store.revision();
      const root = await store.get("/");
      await store.commit(revision, [
        store.insert(store.resource("/reconciled", root!, "directory")),
      ]);
      assert.equal((await store.get("/reconciled"))?.kind, "directory");
      assert.equal(await store.revision(), revision + 1);
      await assert.rejects(
        store.commit(revision, [store.insert(store.resource("/stale", root!, "directory"))]),
        { status: 409 },
      );
      assert.equal(await store.get("/stale"), null);
    });
  } finally {
    await dispose();
  }
});
