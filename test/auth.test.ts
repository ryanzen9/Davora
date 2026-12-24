import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { davPath, normalizePath, withinScope } from "../src/auth/paths.ts";
import type { Bindings } from "../src/auth/credentials.ts";

const rootToken = "local-test-administrator-token-123456789";
const rootHeaders = { Authorization: "Bearer " + rootToken, "Content-Type": "application/json" };
const basic = (username: string, token: string) => "Basic " + btoa(username + ":" + token);

it("canonicalizes paths once and enforces directory boundaries", () => {
  assert.equal(davPath("/dav/hello%20world/"), "/hello world");
  assert.equal(davPath("/dav/cafe%CC%81"), "/café");
  assert.equal(davPath("/dav/%252f"), "/%2f");
  assert.throws(() => davPath("/dav/abc%2fdef"));
  assert.throws(() => davPath("/dav/abc%5cdef"));
  assert.throws(() => davPath("/dav/%2e%2e"));
  assert.throws(() => normalizePath("/a//b"));
  assert.throws(() => normalizePath("/a/.."));
  assert.equal(withinScope("/docs/readme", "/docs"), true);
  assert.equal(withinScope("/docs-other", "/docs"), false);
});

it("enforces authentication, isolated credentials, write and management scopes, and revocation", async (t) => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  const bindings: Bindings = { ...env, DAVORA_ADMIN_TOKEN: rootToken };
  const request = (path: string, init: RequestInit = {}) =>
    app.request("https://davora.test" + path, init, bindings);
  const root = (path: string, method = "GET", data?: object) =>
    request("/api/admin" + path, {
      method,
      headers: rootHeaders,
      body: data ? JSON.stringify(data) : undefined,
    });
  const dav = (
    path: string,
    username: string,
    secret: string,
    method = "GET",
    extra: Record<string, string> = {},
  ) =>
    request("/dav" + path, {
      method,
      headers: { Authorization: basic(username, secret), ...extra },
    });
  const json = async <T>(response: Response, status: number) => {
    assert.equal(response.status, status, await response.clone().text());
    return (await response.json()) as T;
  };
  type User = { id: string; username: string };
  type Credential = {
    id: string;
    userId: string;
    secret: string;
    scope: string;
    permission: string;
  };
  try {
    const migration = readFileSync(
      new NodeURL("../migrations/0001_auth.sql", import.meta.url),
      "utf8",
    );
    await env.DB.batch(
      migration
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean)
        .map((statement) => env.DB.prepare(statement)),
    );
    const resources = readFileSync(
      new NodeURL("../migrations/0002_resources.sql", import.meta.url),
      "utf8",
    );
    await env.DB.batch(
      resources
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean)
        .map((statement) => env.DB.prepare(statement)),
    );
    let alice: User, bob: User, reader: Credential, writer: Credential, manager: Credential;
    await t.test("rejects anonymous and insecure requests; provisions isolated users", async () => {
      const anonymous = await request("/dav/");
      assert.equal(anonymous.status, 401);
      assert.match(anonymous.headers.get("WWW-Authenticate") ?? "", /^Basic /);
      const insecure = await app.request("http://davora.test/dav/", {}, bindings);
      assert.equal(insecure.status, 400);
      assert.equal(insecure.headers.get("WWW-Authenticate"), null);
      assert.equal((await request("/api/admin/users")).status, 401);
      assert.equal((await request("/ping")).status, 200);
      alice = await json<User>(await root("/users", "POST", { username: "alice" }), 201);
      bob = await json<User>(await root("/users", "POST", { username: "bob" }), 201);
      assert.notEqual(alice.id, bob.id);
      assert.equal((await root("/users", "POST", { username: "alice" })).status, 409);
      assert.equal((await root("/users", "POST", { username: "ALICE" })).status, 400);
    });

    await t.test(
      "issues individually revocable credentials without storing or re-exposing plaintext",
      async () => {
        const issue = (label: string, permission: string, scope: string) =>
          root("/users/" + alice.id + "/credentials", "POST", { label, permission, scope });
        const response = await issue("laptop", "read", "/docs");
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        reader = await json<Credential>(response, 201);
        writer = await json<Credential>(await issue("desktop", "write", "/docs"), 201);
        manager = await json<Credential>(await issue("manager", "manage", "/docs"), 201);
        assert.match(reader.secret, /^dv_[a-f0-9]{64}$/);
        assert.notEqual(reader.secret, writer.secret);
        const raw = await env.DB.prepare("SELECT secret_hash FROM credentials WHERE id = ?")
          .bind(reader.id)
          .first<string>("secret_hash");
        assert.match(raw ?? "", /^[a-f0-9]{64}$/);
        assert.notEqual(raw, reader.secret);
        const list = await root("/users/" + alice.id + "/credentials");
        assert.equal(list.status, 200);
        const body = await list.text();
        assert.equal(body.includes(reader.secret), false);
        assert.equal(body.includes("secret_hash"), false);
      },
    );

    await t.test("restricts source and destination paths and access methods", async () => {
      assert.equal((await dav("/docs/file", alice.username, reader.secret)).status, 404);
      assert.equal((await dav("/docs/file", bob.username, reader.secret)).status, 401);
      assert.equal((await dav("/docs-other", alice.username, reader.secret)).status, 403);
      assert.equal((await dav("/docs%2Ffile", alice.username, writer.secret)).status, 400);
      assert.equal((await dav("/docs/file", alice.username, reader.secret, "PUT")).status, 403);
      assert.equal((await dav("/docs/file", alice.username, writer.secret, "PUT")).status, 409);
      assert.equal(
        (
          await dav("/docs/file", alice.username, writer.secret, "MOVE", {
            Destination: "https://davora.test/dav/other/file",
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await dav("/docs/file", alice.username, writer.secret, "COPY", {
            Destination: "https://foreign.test/dav/docs/file",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await dav("/docs/file", alice.username, writer.secret, "COPY", {
            Destination: "/dav/docs/copy",
          })
        ).status,
        404,
      );
      assert.equal((await dav("/docs", alice.username, manager.secret)).status, 401);
      assert.equal(
        (
          await request("/api/admin/users", {
            headers: { Authorization: "Bearer " + writer.secret },
          })
        ).status,
        401,
      );
    });

    await t.test("scoped managers cannot escalate or administer other users", async () => {
      const manage = (user: User, scope: string, permission: string) =>
        request("/api/admin/users/" + user.id + "/credentials", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + manager.secret,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ label: "delegated", scope, permission }),
        });
      assert.equal((await manage(alice, "/docs/sub", "write")).status, 201);
      assert.equal((await manage(alice, "/", "write")).status, 403);
      assert.equal((await manage(alice, "/docs", "manage")).status, 403);
      assert.equal((await manage(bob, "/docs", "write")).status, 403);
      assert.equal(
        (
          await request("/api/admin/users", {
            headers: { Authorization: "Bearer " + manager.secret },
          })
        ).status,
        403,
      );
      const list = await request("/api/admin/users/" + alice.id + "/credentials", {
        headers: { Authorization: "Bearer " + manager.secret },
      });
      assert.equal(list.status, 200);
      const listBody = await list.text();
      assert.equal(listBody.includes(manager.id), false);
      assert.equal(listBody.includes(reader.secret), false);
    });

    await t.test(
      "revokes one device without affecting other devices, and disables the whole account",
      async () => {
        assert.equal(
          (await root("/users/" + alice.id + "/credentials/" + reader.id, "DELETE")).status,
          204,
        );
        assert.equal((await dav("/docs/file", alice.username, reader.secret)).status, 401);
        assert.equal((await dav("/docs/file", alice.username, writer.secret)).status, 404);
        assert.equal((await root("/users/" + alice.id, "PATCH", { disabled: true })).status, 200);
        assert.equal((await dav("/docs/file", alice.username, writer.secret)).status, 401);
        assert.equal(
          (
            await request("/api/admin/users/" + alice.id + "/credentials", {
              headers: { Authorization: "Bearer " + manager.secret },
            })
          ).status,
          401,
        );
      },
    );
  } finally {
    await dispose();
  }
});
