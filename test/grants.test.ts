import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { findPrincipal } from "../src/auth/credentials.ts";
import { credentialGuard } from "../src/auth/resource-access.ts";
import { Store } from "../src/dav/store.ts";
const origin = "https://davora.test",
  password = "local-grant-password";
const cookie = (r: Response) => {
  const v = r.headers.get("Set-Cookie");
  assert.ok(v);
  return v.split(";")[0];
};
it("global roots, shared directory grant and stable device scopes", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    const req = (p: string, method = "GET", data?: object, session?: string) =>
      app.request(
        origin + "/api/v1" + p,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...(session ? { Cookie: session } : {}),
          },
          body: data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const expect = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const json = async <T>(r: Response, status: number) =>
      (await (await expect(r, status)).json()) as T;
    const admin = cookie(
      await expect(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    const create = async (username: string) =>
      (
        await json<{ user: { id: string } }>(
          await req("/admin/users", "POST", { username, password }, admin),
          201,
        )
      ).user.id;
    const owner = await create("owner"),
      guest = await create("guest");
    const guestCookie = cookie(
      await expect(await req("/auth/login", "POST", { username: "guest", password }), 200),
    );
    const issue = async (body: object, session: string, path = "/credentials") =>
      (
        await json<{ credential: { id: string; secret: string } }>(
          await req(path, "POST", body, session),
          201,
        )
      ).credential;
    const writer = await issue(
      { scope: "/", label: "owner", permission: "write" },
      admin,
      "/admin/users/" + owner + "/credentials",
    );
    const dav = (
      method: string,
      path: string,
      username: string,
      secret: string,
      body?: string,
      extra: Record<string, string> = {},
    ) =>
      app.request(
        origin + "/dav" + path,
        {
          method,
          headers: { Authorization: "Basic " + btoa(username + ":" + secret), ...extra },
          body,
        },
        env,
      );
    await expect(await dav("MKCOL", "/shared", "owner", writer.secret), 201);
    await expect(await dav("PUT", "/shared/file.txt", "owner", writer.secret, "original"), 201);
    await expect(await dav("PUT", "/private.txt", "owner", writer.secret, "private"), 201);
    const scope = await env.DB.prepare(
      "SELECT id FROM dav_resources WHERE user_id=? AND path='/shared'",
    )
      .bind(owner)
      .first<string>("id");
    assert.ok(scope);
    await expect(
      await req(
        "/credentials",
        "POST",
        { resourceId: scope, label: "unauthorized", permission: "read" },
        guestCookie,
      ),
      404,
    );
    const global = await json<{ roots: unknown[] }>(
      await req("/resources/roots", "GET", undefined, admin),
      200,
    );
    assert.equal(global.roots.length, 3);
    const only = await json<{ roots: unknown[] }>(
      await req("/resources/roots", "GET", undefined, guestCookie),
      200,
    );
    assert.equal(only.roots.length, 1);
    const url = "/admin/users/" + guest + "/grants";
    await expect(
      await req(url, "POST", { resourceId: scope, permission: "read" }, guestCookie),
      403,
    );
    const { grant } = await json<{ grant: { id: string } }>(
      await req(url, "POST", { resourceId: scope, permission: "read" }, admin),
      201,
    );
    const roots = await json<{ roots: { id: string; name: string }[] }>(
      await req("/resources/roots", "GET", undefined, guestCookie),
      200,
    );
    assert.equal(roots.roots.length, 2);
    assert.ok(roots.roots.some((x) => x.id === scope && x.name === "shared"));
    await expect(
      await req(
        "/credentials",
        "POST",
        { resourceId: scope, label: "no write", permission: "write" },
        guestCookie,
      ),
      404,
    );
    const read = await issue(
      { resourceId: scope, label: "reader", permission: "read" },
      guestCookie,
    );
    assert.equal(
      await (await expect(await dav("GET", "/shared/file.txt", "guest", read.secret), 200)).text(),
      "original",
    );
    await expect(await dav("GET", "/private.txt", "guest", read.secret), 403);
    await expect(await dav("PUT", "/shared/no.txt", "guest", read.secret, "no"), 403);
    const changes = await app.request(
      origin + "/api/sync/changes",
      { headers: { Authorization: "Basic " + btoa("guest:" + read.secret) } },
      env,
    );
    assert.equal(changes.status, 403);
    await expect(await req(url + "/" + grant.id, "PATCH", { permission: "write" }, admin), 200);
    const w = await issue({ resourceId: scope, label: "write", permission: "write" }, guestCookie);
    await expect(await dav("PUT", "/shared/new.txt", "guest", w.secret, "shared"), 201);
    assert.equal(
      await (await expect(await dav("GET", "/shared/new.txt", "owner", writer.secret), 200)).text(),
      "shared",
    );
    await expect(await dav("DELETE", "/shared", "guest", w.secret), 403);
    const stale = await findPrincipal(env.DB, w.secret);
    assert.ok(stale);
    const store = new Store(env.DB, owner, credentialGuard(stale));
    await expect(await req(url + "/" + grant.id, "PATCH", { permission: "read" }, admin), 200);
    await assert.rejects(store.checkAccess(), /Access changed/);
    await expect(await dav("PUT", "/shared/no.txt", "guest", w.secret, "no"), 403);
    await expect(
      await dav("MOVE", "/shared", "owner", writer.secret, undefined, {
        Destination: "/dav/moved",
      }),
      201,
    );
    await expect(await dav("MKCOL", "/shared", "owner", writer.secret), 201);
    await expect(await dav("PUT", "/shared/file.txt", "owner", writer.secret, "different"), 201);
    await expect(await dav("GET", "/shared/file.txt", "guest", read.secret), 403);
    assert.equal(
      await (await expect(await dav("GET", "/moved/file.txt", "guest", read.secret), 200)).text(),
      "original",
    );
    const info = await json<{ url: string }>(
      await req("/connection-info?credentialId=" + read.id, "GET", undefined, guestCookie),
      200,
    );
    assert.equal(info.url, origin + "/dav/moved/");
    await expect(await req(url + "/" + grant.id, "DELETE", undefined, admin), 204);
    await expect(await dav("GET", "/moved/file.txt", "guest", read.secret), 401);
    await expect(
      await req("/connection-info?credentialId=" + read.id, "GET", undefined, guestCookie),
      404,
    );
  } finally {
    await dispose();
  }
});
