import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { mintSecret, secretHash } from "../src/auth/credentials.ts";

it("upgrades pre-management D1/R2 data through all eight migrations and validates existing DAV and new web access", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB, 3);
    const secret = mintSecret();
    await env.FILES.put("legacy/key", "legacy contents");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username) VALUES ('legacy','legacy')"),
      env.DB.prepare(
        "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('legacy-device','legacy','old',?,'/','write')",
      ).bind(await secretHash(secret)),
      env.DB.prepare("INSERT INTO dav_spaces(user_id) VALUES ('legacy')"),
      env.DB.prepare(
        "INSERT INTO dav_resources(id,user_id,path,kind,created_at,modified_at,version) VALUES ('legacy-root','legacy','/','directory','2026-01-01','2026-01-01','root-v')",
      ),
      env.DB.prepare(
        "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) VALUES ('legacy-file','legacy','legacy-root','/old.txt','file','legacy/key',15,'2026-01-01','2026-01-01','file-v')",
      ),
      env.DB.prepare(
        "INSERT INTO dav_uploads(object_key,user_id,created_at) VALUES ('legacy/key','legacy','2026-01-01')",
      ),
    ]);
    await applyMigrations(env.DB, 8, 3);
    const origin = "https://davora.test",
      password = "test-upgrade-password";
    const request = (path: string, method = "GET", data?: object, session?: string) =>
      app.request(
        origin + path,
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
    const dav = await app.request(
      origin + "/dav/old.txt",
      { headers: { Authorization: "Basic " + btoa("legacy:" + secret) } },
      env,
    );
    assert.equal(dav.status, 200);
    assert.equal(dav.headers.get("ETag"), '"file-v"');
    assert.equal(await dav.text(), "legacy contents");
    assert.equal(
      (await request("/api/v1/auth/login", "POST", { username: "legacy", password })).status,
      401,
    );
    const setup = await request("/api/v1/setup", "POST", { username: "admin", password });
    assert.equal(setup.status, 201);
    const admin = setup.headers.get("Set-Cookie")!.split(";")[0];
    assert.equal(
      (await request("/api/v1/admin/users/legacy/reset-password", "POST", { password }, admin))
        .status,
      204,
    );
    const login = await request("/api/v1/auth/login", "POST", { username: "legacy", password });
    assert.equal(login.status, 200);
    const session = login.headers.get("Set-Cookie")!.split(";")[0];
    const content = await request(
      "/api/v1/resources/legacy-file/content",
      "GET",
      undefined,
      session,
    );
    assert.equal(content.status, 200);
    assert.equal(await content.text(), "legacy contents");
    const usage = await request("/api/v1/usage", "GET", undefined, session);
    assert.equal(usage.status, 200);
    assert.equal(((await usage.json()) as { usage: { usedBytes: number } }).usage.usedBytes, 15);
    assert.equal(
      await env.DB.prepare(
        "SELECT root.id FROM dav_resources root WHERE user_id='legacy' AND path='/'",
      ).first("id"),
      "legacy-root",
    );
    const published = await request(
      "/api/v1/admin/public-files",
      "POST",
      { resourceId: "legacy-file" },
      admin,
    );
    assert.equal(published.status, 201);
    const share = ((await published.json()) as { publicFile: { contentUrl: string } }).publicFile;
    const publicContent = await app.request(origin + share.contentUrl, {}, env);
    assert.equal(publicContent.status, 200);
    assert.equal(await publicContent.text(), "legacy contents");
    assert.equal(
      (await request("/api/v1/setup", "POST", { username: "oops", password })).status,
      409,
    );
  } finally {
    await dispose();
  }
});
