import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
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
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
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
