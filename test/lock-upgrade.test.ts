import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { secretHash } from "../src/auth/credentials.ts";

it("0007 preserves pre-existing resource locks and supports refresh/unlock on upgraded data", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB, 6);
    const secret = "dv_" + "e".repeat(64);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('legacy-lock','legacy-lock')"),
      env.DB.prepare(
        "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('legacy-device','legacy-lock','Mac',?,'/','write')",
      ).bind(await secretHash(secret)),
    ]);
    const authorization = "Basic " + btoa("legacy-lock:" + secret);
    const req = (
      method: string,
      path: string,
      headers: Record<string, string> = {},
      body?: string,
    ) =>
      app.request(
        "https://davora.test/dav" + path,
        { method, headers: { Authorization: authorization, ...headers }, body },
        env,
      );
    assert.equal((await req("PUT", "/legacy.txt", {}, "existing bytes")).status, 201);
    const token = "opaquelocktoken:00000000-0000-4000-8000-000000000007";
    await env.DB.prepare(
      "INSERT INTO dav_locks(token,user_id,credential_id,path,depth,expires_at) VALUES (?,'legacy-lock','legacy-device','/legacy.txt','0',?)",
    )
      .bind(token, Date.now() + 60000)
      .run();
    await applyMigrations(env.DB, 7, 6);
    const discovery = await req("PROPFIND", "/legacy.txt", { Depth: "0" });
    assert.equal(discovery.status, 207);
    assert.match(await discovery.text(), new RegExp(token));
    assert.equal((await req("PUT", "/legacy.txt", {}, "must fail")).status, 423);
    const refresh = await req("LOCK", "/legacy.txt", {
      If: "(<" + token + ">)",
      Timeout: "Second-120",
    });
    assert.equal(refresh.status, 200);
    assert.equal(refresh.headers.get("Lock-Token"), null);
    assert.equal(
      (await req("UNLOCK", "/legacy.txt", { "Lock-Token": "<" + token + ">" })).status,
      204,
    );
    assert.equal(await (await req("GET", "/legacy.txt")).text(), "existing bytes");
  } finally {
    await dispose();
  }
});
