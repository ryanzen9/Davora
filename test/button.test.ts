import { it } from "node:test";
import assert from "node:assert/strict";
import button from "../src/button.ts";
import { createTestEnv } from "./env.ts";
import { applyMigrations } from "./migrations.ts";

it("button deployments require the owner's setup key and accept it only before initialization", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const origin = "https://davora.test";
    const key = crypto.randomUUID();
    const request = (secret?: string, body?: object) =>
      button.fetch(
        new Request(origin + "/api/v1/setup" + (body ? "" : "/status"), {
          method: body ? "POST" : "GET",
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        { ...env, DAVORA_SETUP_KEY: secret },
        {} as ExecutionContext,
      );
    const admin = { username: "owner", password: "example-password" };
    assert.deepEqual(await (await request(key)).json(), {
      initialized: false,
      requiresSetupKey: true,
    });
    assert.equal((await request(undefined, admin)).status, 503);
    assert.equal((await request("short", admin)).status, 503);
    assert.equal((await request(key, admin)).status, 403);
    assert.equal((await request(key, { ...admin, setupKey: crypto.randomUUID() })).status, 403);
    assert.equal((await request(key, { ...admin, setupKey: key })).status, 201);
    assert.deepEqual(await (await request()).json(), { initialized: true });
    assert.equal((await request(key, { ...admin, setupKey: key })).status, 409);
  } finally {
    await dispose();
  }
});
