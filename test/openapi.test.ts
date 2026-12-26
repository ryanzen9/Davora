import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import app from "../src/index.ts";

type Operation = {
  operationId: string;
  "x-required-role": string;
  security: unknown[];
  responses: Record<string, unknown>;
  parameters?: { name?: string; in?: string; $ref?: string }[];
};
it("OpenAPI contract covers every management API route with explicit role, security and responses", () => {
  const spec = JSON.parse(
    readFileSync(new NodeURL("../docs/openapi.json", import.meta.url), "utf8"),
  ) as {
    openapi: string;
    paths: Record<string, Record<string, Operation>>;
    components: Record<string, unknown>;
  };
  assert.equal(spec.openapi, "3.1.0");
  const declared = new Set<string>();
  const operationIds = new Set<string>();
  for (const [path, methods] of Object.entries(spec.paths))
    for (const [method, op] of Object.entries(methods)) {
      const key = method.toUpperCase() + " /api/v1" + path;
      declared.add(key);
      assert.ok(op.operationId);
      assert.ok(!operationIds.has(op.operationId));
      operationIds.add(op.operationId);
      assert.ok(Array.isArray(op.security));
      const publicRoute =
        ["/setup/status", "/setup", "/auth/login"].includes(path) || path.startsWith("/public/");
      assert.equal(op.security.length, publicRoute ? 0 : 1, key);
      assert.equal(
        op["x-required-role"],
        publicRoute ? "public" : path.startsWith("/admin/") ? "admin" : "user",
        key,
      );
      assert.ok(Object.keys(op.responses).some((s) => s.startsWith("2")));
      for (const m of path.matchAll(/\{([^}]+)\}/g))
        assert.ok(
          op.parameters?.some((p) => p.name === m[1] && p.in === "path"),
          key,
        );
      if (["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase()))
        assert.ok(
          op.parameters?.some((p) => p.$ref === "#/components/parameters/Origin"),
          key,
        );
    }
  const registered = new Set(
    app.routes
      .filter(
        (r) =>
          r.path.startsWith("/api/v1/") &&
          !r.path.includes("*") &&
          ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(r.method),
      )
      .map((r) => r.method + " " + r.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")),
  );
  // Hono serves HEAD from a registered GET route. A declared HEAD operation is
  // valid only when the matching GET route exists.
  for (const key of declared) {
    if (!key.startsWith("HEAD ")) continue;
    const getKey = "GET " + key.slice(5);
    if (registered.has(getKey)) registered.add(key);
  }
  assert.deepEqual([...declared].sort(), [...registered].sort());
  const checkRefs = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    for (const [key, item] of Object.entries(v)) {
      if (key === "$ref" && typeof item === "string") {
        assert.ok(item.startsWith("#/"));
        let target: unknown = spec;
        for (const p of item.slice(2).split("/")) {
          assert.ok(target && typeof target === "object" && p in target, item);
          target = (target as Record<string, unknown>)[p];
        }
      } else checkRefs(item);
    }
  };
  checkRefs(spec);
});

it("management API internal errors return sanitized JSON", async () => {
  const db = {
    prepare() {
      throw new Error("sensitive backend details");
    },
  } as unknown as D1Database;
  const response = await app.request(
    "https://davora.test/api/v1/setup/status",
    {},
    { DB: db, FILES: {} as R2Bucket },
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Service unavailable" });
});
