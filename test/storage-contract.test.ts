import { it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestEnv } from "./env.ts";
import { applyMigrations } from "./migrations.ts";
import worker, { app } from "../src/index.ts";
import { createD1Database, createR2ObjectStorage } from "../src/storage/cloudflare.ts";
import { runMaintenance } from "../src/runtime/maintenance.ts";
import { secretHash } from "../src/auth/credentials.ts";
import { runMetadataDatabaseContract, runObjectStorageContract } from "./contracts/storage.ts";

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) controller.error(new TypeError("FixedLengthStream overflow"));
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== length) controller.error(new TypeError("FixedLengthStream length mismatch"));
      },
    });
  }
}

runMetadataDatabaseContract("Cloudflare D1 adapter", async () => {
  const { env, dispose } = await createTestEnv();
  return { db: createD1Database(env.DB), dispose };
});

function createInMemoryStreamR2Bucket(): R2Bucket {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string | null }>();
  return {
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
      options?: R2PutOptions,
    ) {
      let bytes: Uint8Array;
      if (value instanceof ReadableStream) {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          chunks.push(chunk.value);
          total += chunk.value.byteLength;
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      } else {
        bytes = new Uint8Array(0);
      }
      const contentType =
        options?.httpMetadata && !(options.httpMetadata instanceof Headers)
          ? (options.httpMetadata.contentType ?? null)
          : null;
      objects.set(key, { bytes, contentType });
      return {
        size: bytes.byteLength,
        httpMetadata: contentType ? { contentType } : {},
      } as R2Object;
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
        get body() {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(entry.bytes);
              controller.close();
            },
          });
        },
        async arrayBuffer() {
          return entry.bytes.slice().buffer;
        },
      } as unknown as R2ObjectBody;
    },
  } as unknown as R2Bucket;
}

runObjectStorageContract(
  "Cloudflare R2 adapter",
  async () => {
    const { env, dispose } = await createTestEnv();
    return { files: createR2ObjectStorage(env.FILES), dispose };
  },
  // Miniflare's RPC proxy only accepts workerd's native FixedLengthStream, not a JS shim.
  // Exercise createR2ObjectStorage.putStream against an in-memory R2Bucket double here;
  // native streaming is verified in workerd/HTTPS and upload-limits tests.
  async () => {
    const globalWithStream = globalThis as unknown as { FixedLengthStream?: unknown };
    const previousStream = globalWithStream.FixedLengthStream;
    if (previousStream === undefined) globalWithStream.FixedLengthStream = TestFixedLengthStream;
    return {
      files: createR2ObjectStorage(createInMemoryStreamR2Bucket()),
      async dispose() {
        if (previousStream === undefined) delete globalWithStream.FixedLengthStream;
        else globalWithStream.FixedLengthStream = previousStream;
      },
    };
  },
);

it("shared maintenance and scheduled entry collect unreferenced objects, preserve COPY refs, and clean auth", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const db = createD1Database(env.DB);
    const files = createR2ObjectStorage(env.FILES);
    const token = "dv_" + "a".repeat(64);
    const auth = "Basic " + btoa("alice:" + token);
    await db.batch([
      db.prepare("INSERT INTO users(id,username) VALUES ('a','alice')"),
      db
        .prepare(
          "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('c1','a','c1',?,'/','write')",
        )
        .bind(await secretHash(token)),
    ]);

    const created = await app.request(
      "https://davora.test/dav/source.txt",
      { method: "PUT", headers: { Authorization: auth }, body: "shared-content" },
      env,
    );
    assert.equal(created.status, 201);
    const copied = await app.request(
      "https://davora.test/dav/source.txt",
      {
        method: "COPY",
        headers: { Authorization: auth, Destination: "/dav/copy.txt" },
      },
      env,
    );
    assert.equal(copied.status, 201);
    const sharedKey = await db
      .prepare("SELECT object_key FROM dav_resources WHERE user_id='a' AND path='/source.txt'")
      .first<string>("object_key");
    assert.ok(sharedKey);
    const deleted = await app.request(
      "https://davora.test/dav/source.txt",
      { method: "DELETE", headers: { Authorization: auth } },
      env,
    );
    assert.equal(deleted.status, 204);

    // Stage an unreferenced object past both observation windows.
    const orphanKey = "a/orphan-key";
    const oldTime = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    const midTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await files.put(orphanKey, "orphan");
    await db
      .prepare(
        "INSERT INTO dav_uploads(object_key,user_id,created_at,unreferenced_at) VALUES (?,'a',?,?)",
      )
      .bind(orphanKey, oldTime, midTime)
      .run();

    // Seed expired and active sessions and auth rate-limit buckets.
    const now = Date.now();
    await db.batch([
      db
        .prepare(
          "INSERT INTO web_sessions(token_hash,user_id,auth_version,expires_at) VALUES ('expired','a',0,?)",
        )
        .bind(now - 1000),
      db
        .prepare(
          "INSERT INTO web_sessions(token_hash,user_id,auth_version,expires_at) VALUES ('active','a',0,?)",
        )
        .bind(now + 60000),
      db
        .prepare("INSERT INTO auth_attempts(bucket,window,attempts) VALUES ('old-bucket',?,3)")
        .bind(Math.floor(now / 60000) - 5),
      db
        .prepare("INSERT INTO auth_attempts(bucket,window,attempts) VALUES ('new-bucket',?,1)")
        .bind(Math.floor(now / 60000)),
    ]);

    const result = await runMaintenance(db, files, now);
    assert.equal(result.collected, 1);
    assert.equal(await files.head(orphanKey), null);
    assert.equal(await new Response((await files.get(sharedKey))!.body).text(), "shared-content");
    assert.equal(
      await db.prepare("SELECT token_hash FROM web_sessions WHERE token_hash='expired'").first(),
      null,
    );
    assert.ok(
      await db.prepare("SELECT token_hash FROM web_sessions WHERE token_hash='active'").first(),
    );
    assert.equal(
      await db.prepare("SELECT bucket FROM auth_attempts WHERE bucket='old-bucket'").first(),
      null,
    );
    assert.ok(
      await db.prepare("SELECT bucket FROM auth_attempts WHERE bucket='new-bucket'").first(),
    );

    // Worker scheduled entrypoint delegates to the same shared maintenance flow.
    const orphanKey2 = "a/orphan-key-scheduled";
    await files.put(orphanKey2, "orphan-2");
    await db
      .prepare(
        "INSERT INTO dav_uploads(object_key,user_id,created_at,unreferenced_at) VALUES (?,'a',?,?)",
      )
      .bind(orphanKey2, oldTime, midTime)
      .run();
    await db
      .prepare(
        "INSERT INTO web_sessions(token_hash,user_id,auth_version,expires_at) VALUES ('expired-2','a',0,?)",
      )
      .bind(now - 1000)
      .run();
    await worker.scheduled({} as ScheduledController, env);
    assert.equal(await files.head(orphanKey2), null);
    assert.ok(await files.head(sharedKey));
    assert.equal(
      await db.prepare("SELECT token_hash FROM web_sessions WHERE token_hash='expired-2'").first(),
      null,
    );
  } finally {
    await dispose();
  }
});

it("business modules stay decoupled from Cloudflare bindings and local host storage deps", () => {
  function listTsFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? listTsFiles(full) : full.endsWith(".ts") ? [full] : [];
    });
  }

  const businessForbidden = [
    "D1Database",
    "D1PreparedStatement",
    "R2Bucket",
    "R2Object",
    "FixedLengthStream",
    "CF-Connecting-IP",
    "c.env.",
  ];
  for (const dir of ["src/api", "src/auth", "src/dav", "src/http"]) {
    for (const file of listTsFiles(dir)) {
      const source = readFileSync(file, "utf8");
      for (const token of businessForbidden) {
        assert.ok(!source.includes(token), `${file} must not reference ${token}`);
      }
    }
  }

  const hostForbidden = [
    "node:fs",
    "node:sqlite",
    "better-sqlite3",
    "fs/promises",
    "node:http",
    "node:https",
  ];
  const workerFiles = [
    "src/index.ts",
    ...listTsFiles("src/api"),
    ...listTsFiles("src/auth"),
    ...listTsFiles("src/dav"),
    ...listTsFiles("src/http"),
    "src/runtime/cloudflare.ts",
    "src/runtime/context.ts",
    "src/runtime/maintenance.ts",
    "src/runtime/types.ts",
    "src/storage/cloudflare.ts",
    "src/storage/types.ts",
  ];
  for (const file of workerFiles) {
    const source = readFileSync(file, "utf8");
    for (const dep of hostForbidden) {
      assert.ok(!source.includes(dep), `${file} must not import host dependency ${dep}`);
    }
  }
});
