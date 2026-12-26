import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import { Hono } from "hono";
import app from "../src/index.ts";
import type { AppEnv } from "../src/auth/middleware.ts";
import { requireWebAdmin, requireWebSession, webBoundary } from "../src/auth/session.ts";
import { hashPassword } from "../src/auth/passwords.ts";
import { applyMigrations } from "./migrations.ts";

const origin = "https://davora.test";
const password = "test-password-123";
const secondPassword = "test-password-456";
const token = "local-test-administrator-token-123456789";
function cookie(response: Response) {
  const value = response.headers.get("Set-Cookie");
  assert.ok(value);
  assert.match(value, /Secure; HttpOnly; SameSite=Strict/);
  return value.split(";")[0];
}

it("initializes once concurrently; authenticates, changes password, revokes and expires web sessions", async (t) => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const request = (
      path: string,
      method = "GET",
      data?: object,
      session?: string,
      requestOrigin = origin,
      ip = "192.0.2.1",
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: requestOrigin,
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
            ...(session ? { Cookie: session } : {}),
          },
          body: data ? JSON.stringify(data) : undefined,
        },
        { ...env, DAVORA_ADMIN_TOKEN: token },
      );
    assert.deepEqual(await (await request("/setup/status")).json(), { initialized: false });
    assert.equal(
      (
        await request(
          "/setup",
          "POST",
          { username: "bad", password },
          undefined,
          "https://evil.test",
        )
      ).status,
      403,
    );
    assert.equal(
      (await request("/setup", "POST", { username: "admin", password: "short" })).status,
      400,
    );
    const results = await Promise.all([
      request("/setup", "POST", { username: "first", password }),
      request("/setup", "POST", { username: "second", password }),
    ]);
    assert.deepEqual(results.map((res) => res.status).sort(), [201, 409]);
    const created = results.find((res) => res.status === 201)!;
    const currentCookie = cookie(created);
    const { user } = await created.json<{
      user: { id: string; username: string; role: string; capabilities: { manageUsers: boolean } };
    }>();
    assert.equal(user.role, "admin");
    assert.equal(user.capabilities.manageUsers, true);
    assert.equal(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").first("n"),
      1,
    );
    assert.equal(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM dav_resources WHERE user_id=? AND path='/'")
        .bind(user.id)
        .first("n"),
      1,
    );
    assert.match(
      (await env.DB.prepare("SELECT password_hash FROM users WHERE id=?")
        .bind(user.id)
        .first<string>("password_hash")) ?? "",
      /^scrypt\$/,
    );
    assert.equal(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM web_sessions WHERE token_hash=?")
        .bind(currentCookie.split("=")[1])
        .first("n"),
      0,
    );
    assert.deepEqual(await (await request("/setup/status")).json(), { initialized: true });
    assert.equal((await request("/setup", "POST", { username: "third", password })).status, 409);
    assert.equal((await request("/auth/me")).status, 401);
    assert.equal((await request("/auth/me", "GET", undefined, currentCookie)).status, 200);
    assert.equal(
      (await request("/auth/login", "POST", { username: user.username, password: secondPassword }))
        .status,
      401,
    );
    const login = await request("/auth/login", "POST", { username: user.username, password });
    assert.equal(login.status, 200);
    const loginCookie = cookie(login);
    assert.notEqual(loginCookie, currentCookie);
    assert.equal(
      (await request("/auth/logout", "POST", undefined, loginCookie, "https://evil.test")).status,
      403,
    );
    assert.equal((await request("/auth/logout", "POST", undefined, loginCookie)).status, 204);
    assert.equal((await request("/auth/me", "GET", undefined, loginCookie)).status, 401);
    assert.equal((await request("/auth/me", "GET", undefined, currentCookie)).status, 200);
    assert.equal(
      (
        await request(
          "/auth/password",
          "PATCH",
          { currentPassword: password, newPassword: secondPassword },
          currentCookie,
        )
      ).status,
      204,
    );
    assert.equal((await request("/auth/me", "GET", undefined, currentCookie)).status, 401);
    assert.equal(
      (await request("/auth/login", "POST", { username: user.username, password })).status,
      401,
    );
    const latest = await request("/auth/login", "POST", {
      username: user.username,
      password: secondPassword,
    });
    assert.equal(latest.status, 200);
    const latestCookie = cookie(latest);
    const legacyDisable = await app.request(
      origin + "/api/admin/users/" + user.id,
      {
        method: "PATCH",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      },
      { ...env, DAVORA_ADMIN_TOKEN: token },
    );
    assert.equal(legacyDisable.status, 409);
    assert.equal((await request("/auth/me", "GET", undefined, latestCookie)).status, 200);
    // Ordinary account provisioned directly here until RYA-8 adds the user creation API.
    await env.DB.prepare(
      "INSERT INTO users(id,username,password_hash) VALUES ('normal','normal',?)",
    )
      .bind(await hashPassword(password))
      .run();
    const normal = await request("/auth/login", "POST", { username: "normal", password });
    assert.equal(normal.status, 200);
    const normalCookie = cookie(normal);
    const guarded = new Hono<AppEnv>();
    guarded.use("*", webBoundary, requireWebSession, requireWebAdmin);
    guarded.get("/", (c) => c.text("Admin"));
    assert.equal(
      (await guarded.request(origin, { headers: { Cookie: normalCookie } }, env)).status,
      403,
    );
    assert.equal(
      (await guarded.request(origin, { headers: { Cookie: latestCookie } }, env)).status,
      200,
    );
    await env.DB.prepare("UPDATE users SET disabled_at=CURRENT_TIMESTAMP WHERE id='normal'").run();
    assert.equal((await request("/auth/me", "GET", undefined, normalCookie)).status, 401);
    await env.DB.prepare("UPDATE users SET disabled_at=NULL WHERE id='normal'").run();
    assert.equal((await request("/auth/me", "GET", undefined, normalCookie)).status, 401);
    await env.DB.prepare("UPDATE web_sessions SET expires_at=0").run();
    assert.equal((await request("/auth/me", "GET", undefined, latestCookie)).status, 401);
    // Existing DAV credential type is not a web session and login password is not a DAV secret.
    assert.equal(
      (
        await app.request(
          origin + "/dav/",
          { headers: { Authorization: "Basic " + btoa(user.username + ":" + secondPassword) } },
          env,
        )
      ).status,
      401,
    );
    // Start in a fresh minute, even when earlier logins straddle a real clock boundary.
    let now = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    const clock = t.mock.method(Date, "now", () => now);
    const attempt = (password: string) =>
      request("/auth/login", "POST", { username: user.username, password });
    try {
      for (let i = 0; i < 6; i++) {
        assert.equal((await attempt("incorrect-password")).status, 401);
      }
      now += 59_999;
      const limited = await attempt(secondPassword);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("Retry-After"), "60");
      now += 1;
      assert.equal((await attempt(secondPassword)).status, 200);
    } finally {
      clock.mock.restore();
    }
  } finally {
    await dispose();
  }
});

it("0004 preserves legacy users, credentials, and resource IDs", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB, 3);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('legacy','legacy')"),
      env.DB.prepare(
        "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('device','legacy','old','hash','/','write')",
      ),
      env.DB.prepare("INSERT INTO dav_spaces(user_id) VALUES ('legacy')"),
      env.DB.prepare(
        "INSERT INTO dav_resources(id,user_id,path,kind,created_at,modified_at,version) VALUES ('old-root','legacy','/','directory','2026-01-01','2026-01-01','v')",
      ),
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('empty','empty')"),
    ]);
    await applyMigrations(env.DB, 4, 3);
    assert.equal(
      await env.DB.prepare(
        "SELECT id FROM dav_resources WHERE user_id='legacy' AND path='/'",
      ).first("id"),
      "old-root",
    );
    assert.equal(
      await env.DB.prepare("SELECT id FROM credentials WHERE user_id='legacy'").first("id"),
      "device",
    );
    assert.equal(
      await env.DB.prepare("SELECT role FROM users WHERE id='legacy'").first("role"),
      "user",
    );
    assert.equal(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM dav_resources WHERE user_id='empty' AND path='/'",
      ).first("n"),
      1,
    );
    assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM instance_setup").first("n"), 0);
  } finally {
    await dispose();
  }
});
