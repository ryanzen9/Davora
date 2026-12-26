import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import { collectObjects } from "../src/dav/gc.ts";
import { secretHash } from "../src/auth/credentials.ts";
import { isolateUploadBufferBudget, readUploadBounded } from "../src/dav/upload.ts";

const LIMIT = 64 * 1024 * 1024;
const ALICE_TOKEN = "dv_" + "a".repeat(64);
const BOB_TOKEN = "dv_" + "b".repeat(64);
const GRANT_TOKEN = "dv_" + "c".repeat(64);
const basic = (username: string, secret: string) => "Basic " + btoa(username + ":" + secret);
const aliceAuth = basic("alice", ALICE_TOKEN);
const bobAuth = basic("bob", BOB_TOKEN);
const grantAuth = basic("bob", GRANT_TOKEN);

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

async function setup() {
  const { env, dispose } = await createTestEnv();
  await applyMigrations(env.DB);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users(id,username,quota_bytes) VALUES ('a','alice',NULL),('b','bob',NULL)",
    ),
    ...(await Promise.all(
      [
        ["a1", "a", "alice", ALICE_TOKEN, "/", "write"],
        ["b1", "b", "bob", BOB_TOKEN, "/", "write"],
      ].map(async ([id, user, , secret, scope, permission]) =>
        env.DB.prepare(
          "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES (?,?,?,?,?,?)",
        ).bind(id, user, id, await secretHash(secret), scope, permission),
      ),
    )),
  ]);
  return { env, dispose };
}

function put(
  env: Env,
  path: string,
  body: BodyInit | undefined,
  headers: Record<string, string> = {},
  auth = aliceAuth,
  bindings: Env = env,
) {
  return app.request(
    "https://davora.test/dav" + path,
    {
      method: "PUT",
      headers: { Authorization: auth, "Content-Type": "application/octet-stream", ...headers },
      body,
    },
    bindings,
  );
}

function streamPut(
  env: Env,
  path: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
  auth = aliceAuth,
  bindings: Env = env,
) {
  const init = {
    method: "PUT",
    headers: { Authorization: auth, "Content-Type": "application/octet-stream", ...headers },
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" };
  return app.fetch(new Request("https://davora.test/dav" + path, init), bindings);
}

function get(env: Env, path: string, auth = aliceAuth) {
  return app.request("https://davora.test/dav" + path, { headers: { Authorization: auth } }, env);
}

async function expectBytes(res: Response, expected: Uint8Array, label: string) {
  if (res.status !== 200) assert.fail(label + ": " + res.status + " " + (await res.text()));
  const reader = res.body!.getReader();
  let offset = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const size = chunk.value.byteLength;
    if (offset + size > expected.byteLength) assert.fail(label + ": response too long");
    const actual = Buffer.from(chunk.value.buffer, chunk.value.byteOffset, size);
    const wanted = Buffer.from(expected.buffer, expected.byteOffset + offset, size);
    assert.equal(Buffer.compare(actual, wanted), 0, label + ": byte mismatch at " + offset);
    offset += size;
  }
  assert.equal(offset, expected.byteLength, label + ": response length");
}

function patternBytes(length: number) {
  const result = new Uint8Array(length);
  const seed = new Uint8Array(64 * 1024);
  for (let i = 0; i < seed.length; i++) seed[i] = (i * 37 + 11) & 255;
  for (let offset = 0; offset < length; offset += seed.length)
    result.set(seed.subarray(0, Math.min(seed.length, length - offset)), offset);
  return result;
}

function quotaTrackingFiles(env: Env) {
  let writes = 0;
  const keys: string[] = [];
  return {
    bindings: {
      ...env,
      FILES: {
        put: async (key: string) => {
          writes++;
          keys.push(key);
          throw new Error("must not write to R2");
        },
      } as unknown as R2Bucket,
    } as Env,
    get writes() {
      return writes;
    },
    keys,
  };
}

function oversizedStream() {
  let pulls = 0;
  let cancelled = false;
  const chunkSize = 1024 * 1024;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        if (pulls <= LIMIT / chunkSize) controller.enqueue(new Uint8Array(chunkSize));
        else if (pulls === LIMIT / chunkSize + 1) controller.enqueue(new Uint8Array(1));
        else controller.error(new Error("request body was read past the limit"));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulls() {
      return pulls;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

it("unknown-length uploads cover empty, 64 MiB boundaries and early cancellation", async (t) => {
  const { env, dispose } = await setup();
  try {
    await t.test("empty file without Content-Length succeeds", async () => {
      const res = await put(env, "/empty.bin", undefined);
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal(await (await get(env, "/empty.bin")).text(), "");
      const row = await env.DB.prepare(
        "SELECT size FROM dav_resources WHERE user_id='a' AND path='/empty.bin'",
      ).first<{ size: number }>();
      assert.equal(row?.size, 0);
    });

    const payload = patternBytes(LIMIT);
    await t.test("64 MiB - 1 bytes is buffered and downloads byte-for-byte", async () => {
      const expected = payload.subarray(0, LIMIT - 1);
      const res = await put(env, "/limit-minus-one.bin", expected);
      assert.equal(res.status, 201, await res.clone().text());
      const row = await env.DB.prepare(
        "SELECT size FROM dav_resources WHERE user_id='a' AND path='/limit-minus-one.bin'",
      ).first<{ size: number }>();
      assert.equal(row?.size, LIMIT - 1);
      await expectBytes(await get(env, "/limit-minus-one.bin"), expected, "64 MiB - 1");
    });

    await t.test("exactly 64 MiB is buffered and downloads byte-for-byte", async () => {
      const res = await put(env, "/limit-exact.bin", payload);
      assert.equal(res.status, 201, await res.clone().text());
      const row = await env.DB.prepare(
        "SELECT size FROM dav_resources WHERE user_id='a' AND path='/limit-exact.bin'",
      ).first<{ size: number }>();
      assert.equal(row?.size, LIMIT);
      await expectBytes(await get(env, "/limit-exact.bin"), payload, "64 MiB exact");
    });

    await t.test(
      "64 MiB + 1 cancels early, writes nothing to R2 and preserves existing content/ETag",
      async () => {
        const created = await put(env, "/existing.bin", "old-content");
        assert.equal(created.status, 201);
        const before = await get(env, "/existing.bin");
        const beforeEtag = before.headers.get("ETag");
        const beforeBytes = await before.text();
        const stagedBefore = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM dav_uploads WHERE user_id='a'",
        ).first<{ n: number }>();
        const files = quotaTrackingFiles(env);
        const source = oversizedStream();
        const res = await streamPut(
          env,
          "/existing.bin",
          source.stream,
          { "If-Match": beforeEtag! },
          aliceAuth,
          files.bindings,
        );
        assert.equal(res.status, 413, await res.clone().text());
        assert.match(await res.text(), /64 MiB/);
        assert.match(res.headers.get("X-Davora-Error") ?? "", /upload_limit_buffered/);
        assert.equal(source.cancelled, true);
        assert.ok(source.pulls <= LIMIT / (1024 * 1024) + 1, "pulled=" + source.pulls);
        assert.equal(files.writes, 0);
        const after = await get(env, "/existing.bin");
        assert.equal(after.status, 200);
        assert.equal(after.headers.get("ETag"), beforeEtag);
        assert.equal(await after.text(), beforeBytes);
        const staged = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM dav_uploads WHERE user_id='a'",
        ).first<{ n: number }>();
        assert.equal(staged?.n, stagedBefore?.n);
      },
    );

    await t.test("a chunk crossing both the size and quota limit prefers 413", async () => {
      const used = await env.DB.prepare(
        "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
      ).first<number>("used_bytes");
      await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
        .bind(used! + LIMIT)
        .run();
      try {
        const files = quotaTrackingFiles(env);
        const source = oversizedStream();
        const res = await streamPut(
          env,
          "/both-limits.bin",
          source.stream,
          {},
          aliceAuth,
          files.bindings,
        );
        assert.equal(res.status, 413, await res.clone().text());
        assert.equal(source.cancelled, true);
        assert.equal(files.writes, 0);
      } finally {
        await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
      }
    });
  } finally {
    await dispose();
  }
});

it("known-length streaming accepts over 64 MiB and validates lengths and fallback", async (t) => {
  const { env, dispose } = await setup();
  const globalWithStream = globalThis as unknown as { FixedLengthStream?: unknown };
  const previousStream = globalWithStream.FixedLengthStream;
  try {
    await t.test(
      "a declared over-limit upload is rejected before reading without streaming",
      async () => {
        delete globalWithStream.FixedLengthStream;
        const files = quotaTrackingFiles(env);
        let pulls = 0;
        let cancelled = false;
        const source = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.enqueue(new Uint8Array(1));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        const res = await streamPut(
          env,
          "/no-streaming-too-big.bin",
          source,
          { "Content-Length": String(LIMIT + 1) },
          aliceAuth,
          files.bindings,
        );
        assert.equal(res.status, 413, await res.clone().text());
        assert.match(await res.text(), /64 MiB/);
        assert.equal(res.headers.get("X-Davora-Error"), "upload_limit_buffered");
        assert.equal(pulls, 0);
        assert.equal(cancelled, false);
        assert.equal(files.writes, 0);
      },
    );

    await t.test("invalid Content-Length values return distinct 400 errors", async () => {
      delete globalWithStream.FixedLengthStream;
      for (const value of ["abc", "-1", "1.5", "9007199254740992"]) {
        const files = quotaTrackingFiles(env);
        const res = await put(
          env,
          "/invalid-length.bin",
          "x",
          { "Content-Length": value },
          aliceAuth,
          files.bindings,
        );
        assert.equal(res.status, 400, value + ": " + (await res.clone().text()));
        assert.match(await res.text(), /Invalid Content-Length/);
        assert.equal(res.headers.get("X-Davora-Error"), "invalid_content_length");
        assert.equal(files.writes, 0);
      }
    });

    await t.test(
      "fallback buffering accepts small files and reports length mismatches",
      async () => {
        delete globalWithStream.FixedLengthStream;
        const ok = await put(env, "/fallback-small.bin", "hello", { "Content-Length": "5" });
        assert.equal(ok.status, 201, await ok.clone().text());
        assert.equal(await (await get(env, "/fallback-small.bin")).text(), "hello");
        const files = quotaTrackingFiles(env);
        const short = await put(
          env,
          "/fallback-mismatch.bin",
          "hi",
          { "Content-Length": "5" },
          aliceAuth,
          files.bindings,
        );
        assert.equal(short.status, 400, await short.clone().text());
        assert.match(await short.text(), /Content length mismatch/);
        assert.equal(short.headers.get("X-Davora-Error"), "content_length_mismatch");
        assert.equal(files.writes, 0);
        const long = await put(
          env,
          "/fallback-mismatch-long.bin",
          "hello!",
          { "Content-Length": "5" },
          aliceAuth,
          files.bindings,
        );
        assert.equal(long.status, 400, await long.clone().text());
        assert.equal(long.headers.get("X-Davora-Error"), "content_length_mismatch");
        assert.equal(files.writes, 0);
      },
    );

    await t.test(
      "known-length streaming above 64 MiB succeeds with FixedLengthStream",
      async () => {
        globalWithStream.FixedLengthStream = TestFixedLengthStream;
        const body = new Uint8Array(LIMIT + 123);
        const seed = new Uint8Array(1024);
        for (let i = 0; i < seed.length; i++) seed[i] = (i * 17 + 3) & 255;
        for (let offset = 0; offset < body.length; offset += seed.length)
          body.set(seed.subarray(0, Math.min(seed.length, body.length - offset)), offset);
        let stored = 0;
        const bindings = {
          ...env,
          FILES: {
            put: async (
              _key: string,
              value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
            ) => {
              assert.ok(value instanceof ReadableStream);
              const reader = value.getReader();
              for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                stored += chunk.value.byteLength;
              }
              return { size: stored } as R2Object;
            },
          } as unknown as R2Bucket,
        } as Env;
        const res = await put(
          env,
          "/streamed-large.bin",
          body,
          { "Content-Length": String(body.byteLength) },
          aliceAuth,
          bindings,
        );
        assert.equal(res.status, 201, await res.clone().text());
        assert.equal(stored, body.byteLength);
        const row = await env.DB.prepare(
          "SELECT size FROM dav_resources WHERE user_id='a' AND path='/streamed-large.bin'",
        ).first<{ size: number }>();
        assert.equal(row?.size, body.byteLength);
      },
    );

    await t.test("streaming mismatches return 400 and preserve the previous file", async () => {
      globalWithStream.FixedLengthStream = TestFixedLengthStream;
      const created = await put(env, "/mismatch-target.bin", "old");
      assert.equal(created.status, 201);
      const beforeEtag = created.headers.get("ETag")!;
      const consumingFiles = {
        ...env,
        FILES: {
          put: async (
            _key: string,
            value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
          ) => {
            assert.ok(value instanceof ReadableStream);
            const reader = value.getReader();
            let total = 0;
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              total += chunk.value.byteLength;
            }
            return { size: total } as R2Object;
          },
        } as unknown as R2Bucket,
      } as Env;
      for (const [label, declared, actual] of [
        ["short", 10, "four"],
        ["long", 4, "longer"],
      ] as const) {
        const res = await put(
          env,
          "/mismatch-target.bin",
          actual,
          { "Content-Length": String(declared), "If-Match": beforeEtag },
          aliceAuth,
          consumingFiles,
        );
        assert.equal(res.status, 400, label + ": " + (await res.clone().text()));
        assert.match(await res.text(), /Content length mismatch/);
        assert.equal(res.headers.get("X-Davora-Error"), "content_length_mismatch");
        const after = await get(env, "/mismatch-target.bin");
        assert.equal(after.headers.get("ETag"), beforeEtag);
        assert.equal(await after.text(), "old");
      }
    });
  } finally {
    if (previousStream === undefined) delete globalWithStream.FixedLengthStream;
    else globalWithStream.FixedLengthStream = previousStream;
    await dispose();
  }
});

it("quota pre-checks cover exact use, overwrite deltas, shrinking and shared ownership", async (t) => {
  const { env, dispose } = await setup();
  try {
    await t.test("unlimited quota skips the pre-check and allows uploads", async () => {
      const res = await put(env, "/unlimited.bin", new Uint8Array(100), {
        "Content-Length": "100",
      });
      assert.equal(res.status, 201, await res.clone().text());
    });

    await t.test("exact-full quota allows equal size and rejects growth before R2", async () => {
      const used = (await env.DB.prepare(
        "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
      ).first<number>("used_bytes"))!;
      await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
        .bind(used + 10)
        .run();
      try {
        const files = quotaTrackingFiles(env);
        const rejected = await put(
          env,
          "/quota-over.bin",
          new Uint8Array(11),
          { "Content-Length": "11" },
          aliceAuth,
          files.bindings,
        );
        assert.equal(rejected.status, 507, await rejected.clone().text());
        assert.match(await rejected.text(), /Storage quota exceeded/);
        assert.equal(files.writes, 0);
        const exact = await put(env, "/quota-exact.bin", new Uint8Array(10), {
          "Content-Length": "10",
        });
        assert.equal(exact.status, 201, await exact.clone().text());
        const again = await put(
          env,
          "/quota-exact-over.bin",
          new Uint8Array(1),
          { "Content-Length": "1" },
          aliceAuth,
          files.bindings,
        );
        assert.equal(again.status, 507, await again.clone().text());
        assert.equal(files.writes, 0);
      } finally {
        await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
      }
    });

    await t.test("unknown-length quota breach cancels early with 507 and no R2 write", async () => {
      const used = (await env.DB.prepare(
        "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
      ).first<number>("used_bytes"))!;
      await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
        .bind(used + 5)
        .run();
      try {
        let cancelled = false;
        const source = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(new Uint8Array(3));
              controller.enqueue(new Uint8Array(3));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        const files = quotaTrackingFiles(env);
        const res = await streamPut(
          env,
          "/quota-unknown.bin",
          source,
          {},
          aliceAuth,
          files.bindings,
        );
        assert.equal(res.status, 507, await res.clone().text());
        assert.equal(cancelled, true);
        assert.equal(files.writes, 0);
        const row = await env.DB.prepare(
          "SELECT 1 AS found FROM dav_resources WHERE user_id='a' AND path='/quota-unknown.bin'",
        ).first();
        assert.equal(row, null);
      } finally {
        await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
      }
    });

    await t.test(
      "replacement uses net growth and still allows equal or shrinking over quota",
      async () => {
        await env.DB.prepare(
          "DELETE FROM dav_resources WHERE user_id='a' AND path='/edit.bin'",
        ).run();
        await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
        const created = await put(env, "/edit.bin", "0123456789");
        assert.equal(created.status, 201, await created.clone().text());
        const beforeEtag = (await get(env, "/edit.bin")).headers.get("ETag")!;
        let used = (await env.DB.prepare(
          "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
        ).first<number>("used_bytes"))!;
        await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
          .bind(used + 5)
          .run();
        try {
          const files = quotaTrackingFiles(env);
          const tooBig = await put(
            env,
            "/edit.bin",
            new Uint8Array(16),
            { "Content-Length": "16", "If-Match": beforeEtag },
            aliceAuth,
            files.bindings,
          );
          assert.equal(tooBig.status, 507, await tooBig.clone().text());
          assert.equal(files.writes, 0);
          const unchanged = await get(env, "/edit.bin");
          assert.equal(unchanged.headers.get("ETag"), beforeEtag);
          assert.equal(await unchanged.text(), "0123456789");
          const netExactly = await put(env, "/edit.bin", new Uint8Array(15), {
            "Content-Length": "15",
            "If-Match": beforeEtag,
          });
          assert.equal(netExactly.status, 204, await netExactly.clone().text());
        } finally {
          await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
        }
        used = (await env.DB.prepare(
          "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
        ).first<number>("used_bytes"))!;
        await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
          .bind(Math.max(0, used - 5))
          .run();
        try {
          const current = await get(env, "/edit.bin");
          const etag = current.headers.get("ETag")!;
          const equal = await put(env, "/edit.bin", new Uint8Array(15), {
            "Content-Length": "15",
            "If-Match": etag,
          });
          assert.equal(equal.status, 204, await equal.clone().text());
          const nextEtag = (await get(env, "/edit.bin")).headers.get("ETag")!;
          const shrink = await put(env, "/edit.bin", "123456789012", {
            "Content-Length": "12",
            "If-Match": nextEtag,
          });
          assert.equal(shrink.status, 204, await shrink.clone().text());
          const shrunkEtag = (await get(env, "/edit.bin")).headers.get("ETag")!;
          const grow = await put(env, "/edit.bin", "1234567890123", {
            "Content-Length": "13",
            "If-Match": shrunkEtag,
          });
          assert.equal(grow.status, 507, await grow.clone().text());
          assert.equal(await (await get(env, "/edit.bin")).text(), "123456789012");
        } finally {
          await env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id='a'").run();
        }
      },
    );

    await t.test("shared directory uploads charge the space owner's quota", async () => {
      const folderRes = await app.request(
        "https://davora.test/dav/shared",
        { method: "MKCOL", headers: { Authorization: aliceAuth } },
        env,
      );
      assert.equal(folderRes.status, 201, await folderRes.clone().text());
      const folder = await env.DB.prepare(
        "SELECT id FROM dav_resources WHERE user_id='a' AND path='/shared'",
      ).first<{ id: string }>();
      assert.ok(folder);
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO directory_grants(id,user_id,resource_id,permission) VALUES ('g1','b',?,'write')",
        ).bind(folder.id),
        env.DB.prepare(
          "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission,scope_resource_id,grant_id) VALUES ('g1c','b','shared',?,'/shared','write',?,'g1')",
        ).bind(await secretHash(GRANT_TOKEN), folder.id),
      ]);
      let aliceUsed = (await env.DB.prepare(
        "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
      ).first<number>("used_bytes"))!;
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET quota_bytes=0 WHERE id='b'"),
        env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'").bind(aliceUsed),
      ]);
      try {
        const denied = await put(env, "/shared/owner-full.bin", "x", {}, grantAuth);
        assert.equal(denied.status, 507, await denied.clone().text());
        await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
          .bind(aliceUsed + 1)
          .run();
        const allowed = await put(env, "/shared/owner-room.bin", "x", {}, grantAuth);
        assert.equal(allowed.status, 201, await allowed.clone().text());
        aliceUsed = (await env.DB.prepare(
          "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
        ).first<number>("used_bytes"))!;
        assert.ok(aliceUsed > 0);
        const bobUsed = await env.DB.prepare(
          "SELECT used_bytes FROM dav_usage WHERE user_id='b'",
        ).first<number>("used_bytes");
        assert.equal(bobUsed, 0);
        const bobRow = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM dav_resources WHERE user_id='b' AND path='/owner-room.bin'",
        ).first<{ n: number }>();
        assert.equal(bobRow?.n, 0);
      } finally {
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET quota_bytes=NULL WHERE id IN ('a','b')"),
        ]);
      }
    });
  } finally {
    await dispose();
  }
});

function fixedChunkStream(totalMiB: number, chunk: Uint8Array, onCancel?: () => void) {
  let sent = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent >= totalMiB) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      },
      cancel() {
        onCancel?.();
      },
    },
    { highWaterMark: 0 },
  );
}

function byteSize(value: unknown) {
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  return 0;
}

it("buffered uploads grow without 64 MiB rounding and share an isolate memory budget", async (t) => {
  const { env, dispose } = await setup();
  try {
    await t.test("a 33 MiB unknown-length buffer does not reserve 64 MiB", async () => {
      const chunk = new Uint8Array(1024 * 1024);
      const bytes = await readUploadBounded(
        new Request("https://davora.test/dav/check.bin", {
          method: "PUT",
          body: fixedChunkStream(33, chunk),
          duplex: "half",
        } as RequestInit & { duplex: "half" }),
        LIMIT,
        null,
        null,
      );
      assert.equal(bytes.byteLength, 33 * 1024 * 1024);
      assert.ok(
        bytes.buffer.byteLength <= 36 * 1024 * 1024,
        "backing capacity=" + bytes.buffer.byteLength,
      );
    });

    await t.test(
      "two 33 MiB uploads overlap within budget and both commit in separate spaces",
      async () => {
        assert.equal(isolateUploadBufferBudget.used, 0);
        const chunk = new Uint8Array(1024 * 1024);
        let signalA!: () => void;
        const aAtPut = new Promise<void>((resolve) => {
          signalA = resolve;
        });
        let releaseA!: () => void;
        const aGate = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        let aReleased = false;
        const bindingsA = {
          ...env,
          FILES: {
            put: async (
              _key: string,
              value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
            ) => {
              signalA();
              await aGate;
              aReleased = true;
              return { size: byteSize(value) } as R2Object;
            },
          } as unknown as R2Bucket,
        } as Env;
        const bindingsB = {
          ...env,
          FILES: {
            put: async (
              _key: string,
              value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
            ) => ({ size: byteSize(value) }) as R2Object,
          } as unknown as R2Bucket,
        } as Env;
        const promiseA = streamPut(
          env,
          "/parallel-a.bin",
          fixedChunkStream(33, chunk),
          {},
          bobAuth,
          bindingsA,
        );
        try {
          await aAtPut;
          assert.ok(isolateUploadBufferBudget.used >= 33 * 1024 * 1024);
          const resB = await streamPut(
            env,
            "/parallel-b.bin",
            fixedChunkStream(33, chunk),
            {},
            aliceAuth,
            bindingsB,
          );
          assert.equal(resB.status, 201, await resB.clone().text());
          assert.equal(aReleased, false, "B finished while A still held its buffer");
          assert.ok(isolateUploadBufferBudget.used < 40 * 1024 * 1024);
        } finally {
          releaseA();
        }
        const resA = await promiseA;
        assert.equal(resA.status, 201, await resA.clone().text());
        assert.equal(aReleased, true);
        assert.equal(isolateUploadBufferBudget.used, 0);
        const rows = await env.DB.prepare(
          "SELECT user_id,path,size FROM dav_resources WHERE path IN ('/parallel-a.bin','/parallel-b.bin') ORDER BY user_id",
        ).all<{ user_id: string; path: string; size: number }>();
        assert.deepEqual(rows.results, [
          { user_id: "a", path: "/parallel-b.bin", size: 33 * 1024 * 1024 },
          { user_id: "b", path: "/parallel-a.bin", size: 33 * 1024 * 1024 },
        ]);
      },
    );

    await t.test(
      "two 60 MiB uploads exceed budget: one returns 503, preserves old content and recovers",
      async () => {
        assert.equal(isolateUploadBufferBudget.used, 0);
        const old = await put(env, "/budget-old.bin", "old-content", {}, aliceAuth);
        assert.equal(old.status, 201, await old.clone().text());
        const oldBefore = await get(env, "/budget-old.bin", aliceAuth);
        const oldEtag = oldBefore.headers.get("ETag")!;
        const oldText = await oldBefore.text();
        const chunk = new Uint8Array(1024 * 1024);
        let signalA!: () => void;
        const aAtPut = new Promise<void>((resolve) => {
          signalA = resolve;
        });
        let releaseA!: () => void;
        const aGate = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        const bindingsA = {
          ...env,
          FILES: {
            put: async (
              _key: string,
              value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
            ) => {
              signalA();
              await aGate;
              return { size: byteSize(value) } as R2Object;
            },
          } as unknown as R2Bucket,
        } as Env;
        let bWrites = 0;
        const bindingsB = {
          ...env,
          FILES: {
            put: async () => {
              bWrites++;
              throw new Error("B must fail before writing R2");
            },
          } as unknown as R2Bucket,
        } as Env;
        let bCancelled = false;
        const promiseA = streamPut(
          env,
          "/budget-a60.bin",
          fixedChunkStream(60, chunk),
          {},
          bobAuth,
          bindingsA,
        );
        try {
          await aAtPut;
          assert.equal(isolateUploadBufferBudget.used, 60 * 1024 * 1024);
          const resB = await streamPut(
            env,
            "/budget-old.bin",
            fixedChunkStream(60, chunk, () => {
              bCancelled = true;
            }),
            { "If-Match": oldEtag },
            aliceAuth,
            bindingsB,
          );
          assert.equal(resB.status, 503, await resB.clone().text());
          assert.match(await resB.text(), /Upload buffer is busy/);
          assert.equal(resB.headers.get("X-Davora-Error"), "upload_buffer_busy");
          assert.equal(bCancelled, true);
          assert.equal(bWrites, 0);
          assert.equal(isolateUploadBufferBudget.used, 60 * 1024 * 1024);
          const oldAfter = await get(env, "/budget-old.bin", aliceAuth);
          assert.equal(oldAfter.headers.get("ETag"), oldEtag);
          assert.equal(await oldAfter.text(), oldText);
        } finally {
          releaseA();
        }
        const resA = await promiseA;
        assert.equal(resA.status, 201, await resA.clone().text());
        assert.equal(isolateUploadBufferBudget.used, 0);
        const recoveredReal = await streamPut(
          env,
          "/budget-recovered-real.bin",
          fixedChunkStream(1, chunk),
          {},
          aliceAuth,
          env,
        );
        assert.equal(recoveredReal.status, 201, await recoveredReal.clone().text());
        assert.equal(isolateUploadBufferBudget.used, 0);
        const restored = await env.DB.prepare(
          "SELECT path FROM dav_resources WHERE user_id='a' AND path='/budget-recovered-real.bin'",
        ).first<{ path: string }>();
        assert.equal(restored?.path, "/budget-recovered-real.bin");
      },
    );
  } finally {
    await dispose();
  }
});

it("REST upload errors return safe JSON messages with machine-readable codes", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const origin = "https://davora.test";
    const setup = await app.request(
      origin + "/api/v1/setup",
      {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "local-upload-password" }),
      },
      env,
    );
    assert.equal(setup.status, 201, await setup.clone().text());
    const cookie = setup.headers.get("Set-Cookie")!.split(";")[0];
    const root = await env.DB.prepare(
      "SELECT id FROM dav_resources WHERE path='/' LIMIT 1",
    ).first<string>("id");
    assert.ok(root);
    const upload = (name: string, headers: Record<string, string>) =>
      app.request(
        origin + "/api/v1/resources/upload?parentId=" + root + "&name=" + name,
        {
          method: "POST",
          headers: {
            Origin: origin,
            Cookie: cookie,
            "Content-Type": "application/octet-stream",
            ...headers,
          },
          body: "x",
        },
        env,
      );
    delete (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream;
    const invalid = await upload("invalid.bin", { "Content-Length": "abc" });
    assert.equal(invalid.status, 400, await invalid.clone().text());
    assert.deepEqual(await invalid.json(), {
      error: "Invalid Content-Length",
      code: "invalid_content_length",
    });
    const buffered = await upload("buffered.bin", { "Content-Length": String(LIMIT + 1) });
    assert.equal(buffered.status, 413, await buffered.clone().text());
    assert.deepEqual(await buffered.json(), {
      error: "Upload exceeds the 64 MiB buffered limit; use the web app or send Content-Length",
      code: "upload_limit_buffered",
    });
  } finally {
    await dispose();
  }
});
it("a commit failing after the quota pre-check preserves the old file and collects the orphan", async () => {
  const { env, dispose } = await setup();
  try {
    const created = await put(env, "/race.bin", "old");
    assert.equal(created.status, 201, await created.clone().text());
    const before = await get(env, "/race.bin");
    const beforeEtag = before.headers.get("ETag")!;
    const oldResource = await env.DB.prepare(
      "SELECT object_key FROM dav_resources WHERE user_id='a' AND path='/race.bin'",
    ).first<{ object_key: string }>();
    assert.ok(oldResource?.object_key);
    const used = (await env.DB.prepare(
      "SELECT used_bytes FROM dav_usage WHERE user_id='a'",
    ).first<number>("used_bytes"))!;
    await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
      .bind(used + 5)
      .run();
    let lowered = false;
    const bindings = {
      ...env,
      FILES: new Proxy(env.FILES, {
        get(target, property) {
          if (property === "put")
            return async (
              key: string,
              value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
              options?: R2PutOptions,
            ) => {
              const stored = await target.put(key, value, options);
              if (!lowered) {
                lowered = true;
                await env.DB.prepare("UPDATE users SET quota_bytes=? WHERE id='a'")
                  .bind(used)
                  .run();
              }
              return stored;
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as R2Bucket,
    } as Env;
    const failed = await put(
      env,
      "/race.bin",
      "newer",
      { "Content-Length": "5", "If-Match": beforeEtag },
      aliceAuth,
      bindings,
    );
    assert.equal(failed.status, 507, await failed.clone().text());
    assert.equal(lowered, true);
    const after = await get(env, "/race.bin");
    assert.equal(after.headers.get("ETag"), beforeEtag);
    assert.equal(await after.text(), "old");
    const orphan = await env.DB.prepare(
      "SELECT object_key FROM dav_uploads WHERE user_id='a' AND object_key<>?",
    )
      .bind(oldResource.object_key)
      .first<{ object_key: string }>();
    assert.ok(orphan?.object_key);
    assert.ok(await env.FILES.head(orphan.object_key));
    const day = 24 * 60 * 60 * 1000;
    const time = Date.now() + 2 * day;
    await collectObjects(env.DB, env.FILES, time);
    await collectObjects(env.DB, env.FILES, time + day + 1000);
    assert.equal(await env.FILES.head(orphan.object_key), null);
    assert.ok(await env.FILES.head(oldResource.object_key));
    assert.equal(await (await get(env, "/race.bin")).text(), "old");
  } finally {
    await dispose();
  }
});
