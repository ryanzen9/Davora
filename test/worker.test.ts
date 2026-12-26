import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import app from "../src/index.ts";

it("returns plain text pong", async () => {
  const response = await app.request("/ping");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await response.text(), "pong");
});

it("returns JSON for unknown routes", async () => {
  const response = await app.request("/missing");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Not found" });
});

it("can read and write both local bindings", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await env.DB.exec("CREATE TABLE probe (name TEXT)");
    await env.DB.prepare("INSERT INTO probe VALUES (?)").bind("sample").run();
    const key = await env.DB.prepare("SELECT name FROM probe").first<string>("name");
    assert.equal(key, "sample");
    await env.FILES.put(key, "davora");
    const file = await env.FILES.get("sample");
    assert.equal(await file?.text(), "davora");
  } finally {
    await dispose();
  }
});

it("separates liveness from metadata and object readiness without exposing errors", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    const ready = (bindings: Env) => app.request("/api/ready", {}, bindings);
    assert.equal((await ready(env)).status, 503);
    await env.DB.exec("CREATE TABLE instance_setup(id TEXT)");
    assert.equal((await ready(env)).status, 200);
    const unavailable = {
      ...env,
      FILES: {
        async list() {
          throw Error("private detail");
        },
      },
    } as unknown as Env;
    assert.equal((await app.request("/ping", {}, unavailable)).status, 200);
    const degraded = await ready(unavailable);
    assert.equal(degraded.status, 503);
    assert.equal(await degraded.text(), "unavailable");
  } finally {
    await dispose();
  }
});
