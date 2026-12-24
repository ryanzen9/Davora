import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";

const origin = "https://davora.test";
const password = "local-account-password-1";
const password2 = "local-account-password-2";
const session = (r: Response) => {
  const c = r.headers.get("Set-Cookie");
  assert.ok(c);
  return c.split(";")[0];
};
it("admin user management and personal device credential access", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    const req = (path: string, method = "GET", data?: object, cookie?: string) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...(cookie ? { Cookie: cookie } : {}),
          },
          body: data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const json = async <T>(r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return (await r.json()) as T;
    };
    const setup = await req("/setup", "POST", { username: "admin", password });
    assert.equal(setup.status, 201);
    const admin = session(setup),
      adminId = ((await setup.json()) as { user: { id: string } }).user.id;
    assert.equal((await req("/admin/users")).status, 401);
    assert.equal(
      (await req("/admin/users", "POST", { username: "evil", password, role: "admin" }, admin))
        .status,
      400,
    );
    const alice = (
      await json<{ user: { id: string; role: string } }>(
        await req("/admin/users", "POST", { username: "alice", password }, admin),
        201,
      )
    ).user;
    const bob = (
      await json<{ user: { id: string } }>(
        await req("/admin/users", "POST", { username: "bob", password }, admin),
        201,
      )
    ).user;
    assert.equal(alice.role, "user");
    assert.equal(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM dav_resources WHERE user_id=? AND path='/'")
        .bind(alice.id)
        .first("n"),
      1,
    );
    assert.equal(
      (await req("/admin/users", "POST", { username: "alice", password }, admin)).status,
      409,
    );
    const page = await json<{ users: { username: string }[]; nextCursor: string }>(
      await req("/admin/users?limit=1", "GET", undefined, admin),
      200,
    );
    assert.equal(page.users.length, 1);
    assert.equal(page.users[0].username, "admin");
    assert.equal(page.nextCursor, "admin");
    assert.equal(
      (await req("/admin/users?cursor=" + page.nextCursor, "GET", undefined, admin)).status,
      200,
    );
    assert.equal((await req("/admin/users/" + alice.id, "GET", undefined, admin)).status, 200);
    assert.equal(
      (await req("/admin/users/" + adminId, "PATCH", { disabled: true }, admin)).status,
      409,
    );
    const login = await req("/auth/login", "POST", { username: "alice", password });
    assert.equal(login.status, 200);
    const aliceCookie = session(login);
    assert.equal((await req("/admin/users", "GET", undefined, aliceCookie)).status, 403);
    assert.equal(
      (await req("/admin/users/" + bob.id + "/credentials", "GET", undefined, aliceCookie)).status,
      403,
    );
    assert.equal(
      (
        await req(
          "/credentials",
          "POST",
          { scope: "/", label: "manager", permission: "manage" },
          aliceCookie,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await req(
          "/credentials",
          "POST",
          { scope: "/missing", label: "missing", permission: "write" },
          aliceCookie,
        )
      ).status,
      404,
    );
    const { credential } = await json<{ credential: { id: string; secret: string } }>(
      await req(
        "/credentials",
        "POST",
        { scope: "/", label: "Mac", permission: "write" },
        aliceCookie,
      ),
      201,
    );
    assert.match(credential.secret, /^dv_[a-f0-9]{64}$/);
    const old = await req(
      "/credentials",
      "POST",
      { scope: "/", label: "Old", permission: "read" },
      aliceCookie,
    );
    assert.equal(old.status, 201);
    const oldId = ((await old.json()) as { credential: { id: string } }).credential.id;
    assert.equal(
      (await req("/credentials/" + oldId, "DELETE", undefined, aliceCookie)).status,
      204,
    );
    const p = await json<{ credentials: { id: string }[]; nextCursor: string }>(
      await req("/credentials?limit=1", "GET", undefined, aliceCookie),
      200,
    );
    assert.equal(p.credentials.length, 1);
    assert.ok(p.nextCursor);
    const p2 = await json<{ credentials: { id: string }[]; nextCursor: string | null }>(
      await req("/credentials?limit=1&cursor=" + p.nextCursor, "GET", undefined, aliceCookie),
      200,
    );
    assert.equal(p2.credentials.length, 1);
    assert.notEqual(p2.credentials[0].id, p.credentials[0].id);
    assert.equal(p2.nextCursor, null);
    const listing = await req("/credentials", "GET", undefined, aliceCookie);
    assert.equal(listing.status, 200);
    assert.equal((await listing.text()).includes(credential.secret), false);
    const info = await json<{ url: string; username: string }>(
      await req("/connection-info?credentialId=" + credential.id, "GET", undefined, aliceCookie),
      200,
    );
    assert.equal(info.url, origin + "/dav/");
    assert.equal(info.username, "alice");
    const b = (
      await json<{ credential: { id: string; secret: string } }>(
        await req(
          "/admin/users/" + bob.id + "/credentials",
          "POST",
          { scope: "/", label: "Bob", permission: "read" },
          admin,
        ),
        201,
      )
    ).credential;
    assert.equal((await req("/credentials/" + b.id, "DELETE", undefined, aliceCookie)).status, 404);
    const dav = (username: string, secret: string, method = "PROPFIND") =>
      app.request(
        origin + "/dav/",
        {
          method,
          headers: { Authorization: "Basic " + btoa(username + ":" + secret), Depth: "0" },
        },
        env,
      );
    assert.equal((await dav("alice", credential.secret)).status, 207);
    assert.equal((await dav("bob", b.secret)).status, 207);
    assert.equal(
      (await req("/admin/users/" + alice.id, "PATCH", { disabled: true }, admin)).status,
      200,
    );
    assert.equal((await req("/auth/me", "GET", undefined, aliceCookie)).status, 401);
    assert.equal((await dav("alice", credential.secret)).status, 401);
    assert.equal(
      (await req("/admin/users/" + alice.id, "PATCH", { disabled: false }, admin)).status,
      200,
    );
    assert.equal((await req("/auth/me", "GET", undefined, aliceCookie)).status, 401);
    const again = await req("/auth/login", "POST", { username: "alice", password });
    assert.equal(again.status, 200);
    const another = session(again);
    assert.equal(
      (
        await req(
          "/admin/users/" + alice.id + "/reset-password",
          "POST",
          { password: password2 },
          admin,
        )
      ).status,
      204,
    );
    assert.equal((await req("/auth/me", "GET", undefined, another)).status, 401);
    assert.equal((await req("/auth/login", "POST", { username: "alice", password })).status, 401);
    const renewed = await req("/auth/login", "POST", { username: "alice", password: password2 });
    assert.equal(renewed.status, 200);
    assert.equal(
      (await req("/credentials/" + credential.id, "DELETE", undefined, session(renewed))).status,
      204,
    );
    assert.equal((await dav("alice", credential.secret)).status, 401);
    assert.equal(
      (await req("/admin/users/" + bob.id + "/credentials/" + b.id, "DELETE", undefined, admin))
        .status,
      204,
    );
    assert.equal((await dav("bob", b.secret)).status, 401);
  } finally {
    await dispose();
  }
});
