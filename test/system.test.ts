import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
const origin = "https://davora.test",
  password = "local-system-password";
const cookie = (r: Response) => {
  const v = r.headers.get("Set-Cookie");
  assert.ok(v);
  return v.split(";")[0];
};
it("system health, quota and usage share the DAV/REST commit transaction; audit is safe", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    const req = (
      path: string,
      method = "GET",
      data?: object | string,
      session?: string,
      extra: Record<string, string> = {},
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": typeof data === "string" ? "text/plain" : "application/json",
            ...(session ? { Cookie: session } : {}),
            ...extra,
          },
          body: typeof data === "string" ? data : data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const exp = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const j = async <T>(r: Response, status: number) => (await (await exp(r, status)).json()) as T;
    const admin = cookie(
      await exp(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    const { user } = await j<{ user: { id: string } }>(
      await req("/admin/users", "POST", { username: "normal", password }, admin),
      201,
    );
    const userCookie = cookie(
      await exp(await req("/auth/login", "POST", { username: "normal", password }), 200),
    );
    const root = (
      await j<{ items: { id: string }[] }>(
        await req("/resources", "GET", undefined, userCookie),
        200,
      )
    ).items[0].id;
    const { credential } = await j<{ credential: { id: string; secret: string } }>(
      await req(
        "/credentials",
        "POST",
        { scope: "/", label: "test", permission: "write" },
        userCookie,
      ),
      201,
    );
    const dav = (method: string, path: string, body?: string, extra: Record<string, string> = {}) =>
      app.request(
        origin + "/dav/" + path,
        {
          method,
          headers: { Authorization: "Basic " + btoa("normal:" + credential.secret), ...extra },
          body,
        },
        env,
      );
    const usage = async () =>
      (
        await j<{
          usage: {
            usedBytes: number;
            fileCount: number;
            quotaBytes: number | null;
            remainingBytes: number | null;
          };
        }>(await req("/usage", "GET", undefined, userCookie), 200)
      ).usage;
    const setQuota = async (q: number | null) =>
      await exp(
        await req("/admin/users/" + user.id + "/quota", "PATCH", { quotaBytes: q }, admin),
        200,
      );
    await exp(await req("/admin/system/status", "GET", undefined, userCookie), 403);
    await exp(await req("/admin/audit", "GET", undefined, userCookie), 403);
    await exp(
      await req("/admin/users/" + user.id + "/quota", "PATCH", { quotaBytes: 999 }, userCookie),
      403,
    );
    assert.equal((await usage()).quotaBytes, null);
    await setQuota(8);
    await exp(
      await req("/resources/upload?parentId=" + root + "&name=one.txt", "POST", "1234", userCookie),
      201,
    );
    await exp(await dav("PUT", "two.txt", "5678"), 201);
    assert.deepEqual(await usage(), {
      userId: user.id,
      quotaBytes: 8,
      usedBytes: 8,
      fileCount: 2,
      remainingBytes: 0,
    });
    await exp(await dav("PUT", "too-big.txt", "X"), 507);
    await exp(
      await req(
        "/resources/upload?parentId=" + root + "&name=too-big-rest.txt",
        "POST",
        "X",
        userCookie,
      ),
      507,
    );
    await exp(await dav("COPY", "two.txt", undefined, { Destination: "/dav/copy.txt" }), 507);
    await exp(await dav("DELETE", "two.txt"), 204);
    assert.equal((await usage()).usedBytes, 4);
    await setQuota(3);
    await exp(await dav("PUT", "one.txt", "12"), 204);
    assert.equal((await usage()).usedBytes, 2);
    await setQuota(6);
    const results = await Promise.all([
      dav("PUT", "race-a.txt", "aaaa"),
      req("/resources/upload?parentId=" + root + "&name=race-b.txt", "POST", "bbbb", userCookie),
    ]);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.ok(results.some((r) => r.status === 409 || r.status === 507));
    assert.equal((await usage()).usedBytes, 6);
    assert.equal((await usage()).fileCount, 2);
    await setQuota(null);
    await exp(await dav("PUT", "small.txt", "ab"), 201);
    await exp(await dav("PUT", "big.txt", "1234"), 201);
    await setQuota(1);
    // Net-reducing overwrite is allowed even when still above the lowered quota.
    await exp(await dav("COPY", "small.txt", undefined, { Destination: "/dav/big.txt" }), 204);
    assert.equal((await usage()).usedBytes, 10);
    await exp(await dav("DELETE", "small.txt"), 204);
    await exp(await dav("DELETE", "big.txt"), 204);
    await setQuota(null);

    await exp(await dav("MKCOL", "nested"), 201);
    await exp(await dav("PUT", "nested/test.txt", "123"), 201);
    assert.equal((await usage()).usedBytes, 9);
    await exp(await dav("DELETE", "nested"), 204);
    assert.equal((await usage()).usedBytes, 6);
    const status = await j<{
      status: string;
      totals: { usedBytes: number; fileCount: number; users: number };
      storage: { metadata: string; content: string };
    }>(await req("/admin/system/status", "GET", undefined, admin), 200);
    assert.equal(status.status, "ok");
    assert.equal(status.totals.users, 2);
    assert.equal(status.totals.usedBytes, 6);
    assert.equal(status.storage.content, "ok");
    await exp(
      await req("/auth/login", "POST", { username: "normal", password: "incorrect-password" }),
      401,
    );
    await exp(await req("/credentials/" + credential.id, "DELETE", undefined, userCookie), 204);
    const audit = await j<{
      events: { kind: string; subjectId: string; actorId: string | null }[];
      nextCursor: string | null;
    }>(await req("/admin/audit?limit=100", "GET", undefined, admin), 200);
    for (const kind of [
      "instance.initialized",
      "user.created",
      "auth.login",
      "auth.login_failed",
      "credential.created",
      "credential.revoked",
      "user.quota_changed",
    ])
      assert.ok(
        audit.events.some((e) => e.kind === kind),
        kind,
      );
    const safe = JSON.stringify(audit);
    assert.ok(!safe.includes(password));
    assert.ok(!safe.includes(credential.secret));
    assert.ok(!safe.includes(userCookie));
    const first = await j<{ events: { id: number }[]; nextCursor: string }>(
      await req("/admin/audit?limit=1", "GET", undefined, admin),
      200,
    );
    assert.ok(first.nextCursor);
    const second = await j<{ events: { id: number }[] }>(
      await req("/admin/audit?limit=1&cursor=" + first.nextCursor, "GET", undefined, admin),
      200,
    );
    assert.ok(second.events[0].id < first.events[0].id);
  } finally {
    await dispose();
  }
});
it("0006 upgrade calculates logical byte and file totals without inventing history", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB, 5);
    await env.DB.prepare("INSERT INTO users(id,username) VALUES ('old','old')").run();
    const root = await env.DB.prepare(
      "SELECT id FROM dav_resources WHERE user_id='old' AND path='/'",
    ).first<string>("id");
    await env.DB.prepare(
      "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) VALUES ('existing','old',?,'/a','file','old/key',10,'2026-01-01','2026-01-01','v')",
    )
      .bind(root)
      .run();
    await applyMigrations(env.DB, 6, 5);
    assert.equal(
      await env.DB.prepare("SELECT used_bytes FROM dav_usage WHERE user_id='old'").first(
        "used_bytes",
      ),
      10,
    );
    assert.equal(
      await env.DB.prepare("SELECT file_count FROM dav_usage WHERE user_id='old'").first(
        "file_count",
      ),
      1,
    );
    assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events").first("n"), 0);
  } finally {
    await dispose();
  }
});
