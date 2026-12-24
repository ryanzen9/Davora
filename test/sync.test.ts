import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { Store } from "../src/dav/store.ts";
import { collectObjects } from "../src/dav/gc.ts";
import { secretHash } from "../src/auth/credentials.ts";

type Event = {
  resourceId: string;
  path: string;
  kind: string;
  action: string;
  deleted: boolean;
  etag: string;
  modifiedAt: string;
  changedAt: string;
};
type Page = { changes: Event[]; nextCursor: string | null; hasMore: boolean };
const makeToken = (n: string) => "dv_" + n.repeat(64);
const basic = (user: string, token: string) => "Basic " + btoa(user + ":" + token);
const authA = basic("alice", makeToken("a"));
const authB = basic("alice", makeToken("b"));
const authScoped = basic("alice", makeToken("c"));
const authOther = basic("bob", makeToken("d"));
const authRead = basic("alice", makeToken("e"));

function wrapDB(db: D1Database, batch: (statements: D1PreparedStatement[]) => Promise<D1Result[]>) {
  return new Proxy(db, {
    get(target, key) {
      if (key === "batch") return batch;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}
function wrapBucket(files: R2Bucket, overrides: Partial<R2Bucket>): R2Bucket {
  return new Proxy(files, {
    get(target, key) {
      const value = Reflect.get(overrides, key) ?? Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

it("RYA-5 multi-device state, scope and recovery", async (t) => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('a','alice'),('b','bob')"),
      ...(await Promise.all(
        [
          ["a1", "a", makeToken("a"), "/", "write"],
          ["a2", "a", makeToken("b"), "/", "write"],
          ["a3", "a", makeToken("c"), "/docs", "write"],
          ["b1", "b", makeToken("d"), "/", "write"],
          ["a4", "a", makeToken("e"), "/docs", "read"],
        ].map(async ([id, user, key, scope, permission]) =>
          env.DB.prepare(
            "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES (?,?,?,?,?,?)",
          ).bind(id, user, id, await secretHash(key), scope, permission),
        ),
      )),
    ]);
    const req = (
      method: string,
      path: string,
      auth = authA,
      body?: string,
      headers: Record<string, string> = {},
      bindings = env,
    ) =>
      app.request(
        "https://davora.test" + path,
        { method, headers: { Authorization: auth, ...headers }, body },
        bindings,
      );
    const expect = async (result: Promise<Response> | Response, status: number) => {
      const r = await result;
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const dav = (
      method: string,
      path: string,
      auth = authA,
      body?: string,
      headers: Record<string, string> = {},
      bindings = env,
    ) => req(method, "/dav" + path, auth, body, headers, bindings);
    const history = async (auth = authA, path = "/", cursor: string | null = null, limit = 200) => {
      const query = new URLSearchParams({ path, limit: String(limit) });
      if (cursor !== null) query.set("cursor", cursor);
      return (await (
        await expect(req("GET", "/api/sync/changes?" + query, auth), 200)
      ).json()) as Page;
    };
    const store = new Store(env.DB, "a");
    await t.test(
      "both devices observe create, edit, move and delete; history has stable IDs and tombstones",
      async () => {
        await expect(dav("MKCOL", "/docs"), 201);
        const baseline = await history(authA);
        assert.ok(baseline.nextCursor);
        await expect(dav("MKCOL", "/docs/folder", authB), 201);
        const first = await expect(
          dav("PUT", "/docs/folder/file.txt", authA, "first", { "If-None-Match": "*" }),
          201,
        );
        const read = await expect(dav("GET", "/docs/folder/file.txt", authB), 200);
        assert.equal(await read.text(), "first");
        assert.equal(read.headers.get("ETag"), first.headers.get("ETag"));
        const resource = (await store.get("/docs/folder/file.txt"))!;
        const updated = await expect(
          dav("PUT", "/docs/folder/file.txt", authB, "second", {
            "If-Match": first.headers.get("ETag")!,
          }),
          204,
        );
        assert.notEqual(updated.headers.get("ETag"), first.headers.get("ETag"));
        assert.equal(
          await (await expect(dav("GET", "/docs/folder/file.txt", authA), 200)).text(),
          "second",
        );
        assert.equal((await store.get("/docs/folder/file.txt"))?.id, resource.id);
        await expect(
          dav("MOVE", "/docs/folder", authA, undefined, { Destination: "/dav/docs/renamed" }),
          201,
        );
        assert.equal((await store.get("/docs/renamed/file.txt"))?.id, resource.id);
        await expect(dav("GET", "/docs/folder/file.txt", authB), 404);
        assert.equal(
          await (await expect(dav("GET", "/docs/renamed/file.txt", authB), 200)).text(),
          "second",
        );
        const listing = await (
          await expect(dav("PROPFIND", "/docs", authB, undefined, { Depth: "1" }), 207)
        ).text();
        assert.match(listing, /\/dav\/docs\/renamed\//);
        assert.doesNotMatch(listing, /\/dav\/docs\/folder\//);
        await expect(dav("DELETE", "/docs/renamed", authB), 204);
        await expect(dav("GET", "/docs/renamed/file.txt", authA), 404);
        const page = await history(authA, "/", baseline.nextCursor);
        const fileEvents = page.changes.filter((e) => e.resourceId === resource.id);
        assert.deepEqual(
          fileEvents.map((e) => [e.action, e.path, e.deleted]),
          [
            ["create", "/docs/folder/file.txt", false],
            ["update", "/docs/folder/file.txt", false],
            ["move-from", "/docs/folder/file.txt", true],
            ["move-to", "/docs/renamed/file.txt", false],
            ["delete", "/docs/renamed/file.txt", true],
          ],
        );
        assert.equal(fileEvents[0].etag, first.headers.get("ETag"));
        assert.equal(fileEvents[1].etag, updated.headers.get("ETag"));
        assert.ok(page.changes.some((e) => e.path === "/docs/renamed" && e.action === "delete"));
        assert.deepEqual(await history(authB, "/", page.nextCursor), {
          changes: [],
          nextCursor: page.nextCursor,
          hasMore: false,
        });
      },
    );
    await t.test(
      "cursor paging never exposes out-of-scope changes or global sequences",
      async () => {
        await expect(dav("MKCOL", "/private"), 201);
        await expect(dav("MKCOL", "/docs-other"), 201);
        await expect(dav("PUT", "/private/secret.txt", authA, "private"), 201);
        await expect(dav("PUT", "/docs-other/excluded.txt", authA, "excluded"), 201);
        await expect(dav("PUT", "/docs/visible.txt", authScoped, "visible"), 201);
        await expect(
          dav("MOVE", "/docs/visible.txt", authA, undefined, {
            Destination: "/dav/private/moved.txt",
          }),
          201,
        );
        await expect(dav("PUT", "/private/inbound.txt", authA, "inbound"), 201);
        await expect(
          dav("MOVE", "/private/inbound.txt", authA, undefined, {
            Destination: "/dav/docs/inbound.txt",
          }),
          201,
        );
        await expect(dav("PUT", "/bob.txt", authOther, "bob"), 201);
        const all = await history(authRead, "/docs");
        const scanned: Event[] = [];
        let cursor: string | null = null,
          more = true;
        while (more) {
          const page = await history(authScoped, "/docs", cursor, 2);
          assert.ok(page.changes.length <= 2);
          assert.ok(page.nextCursor && /^[a-f0-9]{32}$/.test(page.nextCursor));
          scanned.push(...page.changes);
          cursor = page.nextCursor;
          more = page.hasMore;
        }
        assert.deepEqual(scanned, all.changes);
        assert.ok(
          scanned.some(
            (e) => e.path === "/docs/visible.txt" && e.action === "move-from" && e.deleted,
          ),
        );
        assert.ok(
          scanned.some(
            (e) => e.path === "/docs/inbound.txt" && e.action === "move-to" && !e.deleted,
          ),
        );
        assert.ok(scanned.every((e) => e.path === "/docs" || e.path.startsWith("/docs/")));
        const serialized = JSON.stringify(scanned);
        assert.doesNotMatch(serialized, /private|docs-other|bob.txt|object_key|sequence|user_id/);
        const outsider = await history(authOther);
        assert.ok(outsider.changes.some((e) => e.path === "/bob.txt"));
        assert.ok(outsider.changes.every((e) => e.path === "/" || e.path === "/bob.txt"));
        const privateCursor = (await history(authA, "/private")).nextCursor!;
        await expect(req("GET", "/api/sync/changes?path=%2F", authScoped), 403);
        await expect(
          req("GET", "/api/sync/changes?path=%2Fdocs&cursor=" + privateCursor, authScoped),
          410,
        );
        await expect(req("GET", "/api/sync/changes?cursor=" + outsider.nextCursor, authA), 410);
        await expect(req("GET", "/api/sync/changes?cursor=invalid", authA), 410);
        await expect(req("GET", "/api/sync/changes?limit=0", authA), 400);
        await expect(req("GET", "/api/sync/changes", ""), 401);
        await expect(
          app.request(
            "http://davora.test/api/sync/changes",
            { headers: { Authorization: authA } },
            env,
          ),
          400,
        );
        const defaultScope = (await (
          await expect(req("GET", "/api/sync/changes", authRead), 200)
        ).json()) as Page;
        assert.deepEqual(defaultScope.changes, all.changes);
      },
    );
    await t.test(
      "controlled concurrent PUTs have exactly one 204, one 412 and one committed update event",
      async () => {
        const initial = await expect(dav("PUT", "/docs/race.txt", authA, "original"), 201);
        const before = await history(authA, "/docs");
        let arrived = 0;
        let release!: () => void;
        const both = new Promise<void>((resolve) => {
          release = resolve;
        });
        const bucket = wrapBucket(env.FILES, {
          put: (async (...args: Parameters<R2Bucket["put"]>) => {
            const result = await env.FILES.put(...args);
            if (++arrived === 2) release();
            await both;
            return result;
          }) as R2Bucket["put"],
        });
        const bindings = { ...env, FILES: bucket };
        const headers = { "If-Match": initial.headers.get("ETag")! };
        const responses = await Promise.all([
          dav("PUT", "/docs/race.txt", authA, "alpha", headers, bindings),
          dav("PUT", "/docs/race.txt", authB, "bravo", headers, bindings),
        ]);
        assert.equal(arrived, 2);
        assert.deepEqual(responses.map((r) => r.status).sort(), [204, 412]);
        const winner = responses[0].status === 204 ? "alpha" : "bravo";
        const result = await expect(dav("GET", "/docs/race.txt", authB), 200);
        assert.equal(await result.text(), winner);
        const events = (await history(authA, "/docs", before.nextCursor)).changes.filter(
          (e) => e.path === "/docs/race.txt",
        );
        assert.equal(events.length, 1);
        assert.equal(events[0].action, "update");
        assert.equal(events[0].etag, result.headers.get("ETag"));
        const payload = (await store.get("/docs/race.txt"))!;
        assert.equal(await (await env.FILES.get(payload.object_key!))!.text(), winner);
        let createArrived = 0;
        let releaseCreate!: () => void;
        const createBarrier = new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
        const createBucket = wrapBucket(env.FILES, {
          put: (async (...args: Parameters<R2Bucket["put"]>) => {
            const obj = await env.FILES.put(...args);
            if (++createArrived === 2) releaseCreate();
            await createBarrier;
            return obj;
          }) as R2Bucket["put"],
        });
        const create = await Promise.all([
          dav(
            "PUT",
            "/docs/create-race",
            authA,
            "A",
            { "If-None-Match": "*" },
            { ...env, FILES: createBucket },
          ),
          dav(
            "PUT",
            "/docs/create-race",
            authB,
            "B",
            { "If-None-Match": "*" },
            { ...env, FILES: createBucket },
          ),
        ]);
        assert.deepEqual(create.map((r) => r.status).sort(), [201, 412]);
      },
    );
    await t.test("a concurrent unrelated resource change is a 409, not a false 412", async () => {
      const initial = await expect(dav("PUT", "/docs/independent.txt", authA, "original"), 201);
      let injected = false;
      const bucket = wrapBucket(env.FILES, {
        put: (async (...args: Parameters<R2Bucket["put"]>) => {
          const obj = await env.FILES.put(...args);
          if (!injected) {
            injected = true;
            await expect(dav("MKCOL", "/unrelated", authB), 201);
          }
          return obj;
        }) as R2Bucket["put"],
      });
      await expect(
        dav(
          "PUT",
          "/docs/independent.txt",
          authA,
          "changed",
          { "If-Match": initial.headers.get("ETag")! },
          { ...env, FILES: bucket },
        ),
        409,
      );
      assert.equal(
        await (await expect(dav("GET", "/docs/independent.txt", authB), 200)).text(),
        "original",
      );
      await expect(
        dav("PUT", "/docs/independent.txt", authA, "changed", {
          "If-Match": initial.headers.get("ETag")!,
        }),
        204,
      );
    });
    await t.test(
      "failed R2 or D1 publication leaves content/history unchanged; receipt recovers a lost response once",
      async () => {
        const created = await expect(dav("PUT", "/docs/recovery.txt", authA, "old"), 201);
        const etag = created.headers.get("ETag")!;
        const before = await history(authA, "/docs");
        const failed = wrapBucket(env.FILES, {
          put: (async () => {
            throw new Error("R2 fail");
          }) as R2Bucket["put"],
        });
        await expect(
          dav(
            "PUT",
            "/docs/recovery.txt",
            authA,
            "bad",
            { "If-Match": etag },
            { ...env, FILES: failed },
          ),
          503,
        );
        const dbFailure = wrapDB(env.DB, async () => {
          throw new Error("D1 did not commit");
        });
        await expect(
          dav(
            "PUT",
            "/docs/recovery.txt",
            authA,
            "bad",
            { "If-Match": etag },
            { ...env, DB: dbFailure },
          ),
          503,
        );
        assert.equal(
          await (await expect(dav("GET", "/docs/recovery.txt", authB), 200)).text(),
          "old",
        );
        assert.deepEqual((await history(authA, "/docs", before.nextCursor)).changes, []);
        let lost = false;
        const dbLost = wrapDB(env.DB, async (statements) => {
          const result = await env.DB.batch(statements);
          if (!lost) {
            lost = true;
            throw new Error("response lost AFTER commit");
          }
          return result;
        });
        const success = await expect(
          dav(
            "PUT",
            "/docs/recovery.txt",
            authA,
            "new",
            { "If-Match": etag },
            { ...env, DB: dbLost },
          ),
          204,
        );
        assert.equal(
          await (await expect(dav("GET", "/docs/recovery.txt", authB), 200)).text(),
          "new",
        );
        const events = (await history(authA, "/docs", before.nextCursor)).changes.filter(
          (e) => e.path === "/docs/recovery.txt",
        );
        assert.equal(events.length, 1);
        assert.equal(events[0].etag, success.headers.get("ETag"));
        await expect(dav("PUT", "/docs/recovery.txt", authB, "stale", { "If-Match": etag }), 412);
      },
    );
    await t.test(
      "scoped PROPFIND cannot expose child paths moved out of scope mid-read",
      async () => {
        await expect(dav("MKCOL", "/scope-race"), 201);
        await expect(dav("PUT", "/scope-race/hidden.txt", authA, "fixture"), 201);
        const scopedToken = makeToken("f");
        await env.DB.prepare(
          "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('race','a','race',?,'/scope-race','read')",
        )
          .bind(await secretHash(scopedToken))
          .run();
        const scopedAuth = basic("alice", scopedToken);
        let moved = false;
        const db = new Proxy(env.DB, {
          get(target, key) {
            if (key === "prepare")
              return (sql: string) => {
                const prepared = target.prepare(sql);
                if (!sql.startsWith("SELECT * FROM dav_resources WHERE user_id=? AND path=?"))
                  return prepared;
                return new Proxy(prepared, {
                  get(stmt, prop) {
                    if (prop === "bind")
                      return (...args: unknown[]) => {
                        const bound = stmt.bind(...args);
                        if (args[1] !== "/scope-race") return bound;
                        return new Proxy(bound, {
                          get(b, method) {
                            if (method === "first")
                              return async () => {
                                const old = await b.first();
                                if (!moved) {
                                  moved = true;
                                  await expect(
                                    dav("MOVE", "/scope-race", authB, undefined, {
                                      Destination: "/dav/private/scope-race",
                                    }),
                                    201,
                                  );
                                }
                                return old;
                              };
                            const value = Reflect.get(b, method);
                            return typeof value === "function" ? value.bind(b) : value;
                          },
                        });
                      };
                    const value = Reflect.get(stmt, prop);
                    return typeof value === "function" ? value.bind(stmt) : value;
                  },
                });
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const result = await expect(
          dav("PROPFIND", "/scope-race", scopedAuth, undefined, { Depth: "1" }, { ...env, DB: db }),
          404,
        );
        assert.equal(moved, true);
        assert.doesNotMatch(await result.text(), /private|hidden/);
        await expect(dav("GET", "/private/scope-race/hidden.txt", scopedAuth), 403);
        await env.DB.prepare(
          "UPDATE credentials SET revoked_at=CURRENT_TIMESTAMP WHERE id='race'",
        ).run();
        await expect(req("GET", "/api/sync/changes", scopedAuth), 401);
      },
    );
    await t.test(
      "collector retains a concurrent late requeue marker and never deletes referenced bytes",
      async () => {
        const key = "a/late-test";
        await store.stage(key);
        await env.FILES.put(key, "staged");
        const day = 86400000;
        const start = Date.now() + 2 * day;
        await collectObjects(env.DB, env.FILES, start);
        let requeued = false;
        const bucket = wrapBucket(env.FILES, {
          delete: async (keys: string | string[]) => {
            await env.FILES.delete(keys);
            if (!requeued && Array.isArray(keys) && keys.includes(key)) {
              requeued = true;
              // Simulate the upload completing just after the R2 delete, before D1 cleanup acknowledgment.
              await env.FILES.put(key, "late");
              await store.requeueRetiredUpload(key);
            }
          },
        });
        await collectObjects(env.DB, bucket, start + day + 1000);
        assert.equal(requeued, true);
        assert.ok(await env.FILES.head(key));
        await collectObjects(env.DB, env.FILES, start + 2 * day + 2000);
        assert.equal(await env.FILES.head(key), null);
        const r = (await store.get("/docs/recovery.txt"))!;
        assert.ok(await env.FILES.head(r.object_key!));
      },
    );
  } finally {
    await dispose();
  }
});

it("0003 upgrade backfills current resource metadata without fabricating past history", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB, 2);
    await env.DB.prepare("INSERT INTO users(id,username) VALUES ('legacy','legacy')").run();
    const store = new Store(env.DB, "legacy");
    await store.initialize();
    const root = (await store.get("/"))!;
    const item = store.resource("/existing", root, "directory");
    // Construct the pre-0003 data directly: current Store.commit requires the
    // complete deployed migration set. This test deliberately uses 0002/0003.
    await store.insert(item).run();
    await applyMigrations(env.DB, 3, 2);
    const events = await env.DB.prepare(
      "SELECT resource_id,path,action FROM dav_changes WHERE user_id='legacy' ORDER BY path",
    ).all<{ resource_id: string; path: string; action: string }>();
    assert.deepEqual(events.results, [
      { resource_id: root.id, path: "/", action: "create" },
      { resource_id: item.id, path: "/existing", action: "create" },
    ]);
    await store.remove("/existing").run();
    const deleted = await env.DB.prepare(
      "SELECT action FROM dav_changes WHERE resource_id=? ORDER BY sequence",
    )
      .bind(item.id)
      .all<{ action: string }>();
    assert.deepEqual(
      deleted.results.map((r) => r.action),
      ["create", "delete"],
    );
  } finally {
    await dispose();
  }
});
