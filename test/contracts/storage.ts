import { it } from "node:test";
import assert from "node:assert/strict";
import {
  ObjectStreamLengthError,
  type MetadataDatabase,
  type ObjectStorage,
} from "../../src/storage/types.ts";
import { applyMigrations } from "../migrations.ts";

function chunkedStream(data: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
        controller.enqueue(data.subarray(offset, Math.min(data.byteLength, offset + chunkSize)));
      }
      controller.close();
    },
  });
}

export function runMetadataDatabaseContract(
  suiteName: string,
  setup: () => Promise<{ db: MetadataDatabase; dispose: () => Promise<void> }>,
) {
  it(`${suiteName}: queries rows, columns, null misses and affected rows`, async () => {
    const { db, dispose } = await setup();
    try {
      await applyMigrations(db as unknown as D1Database);
      await db.prepare("INSERT INTO users(id,username) VALUES (?,?)").bind("u1", "alice").run();

      const row = await db
        .prepare("SELECT id, username FROM users WHERE id=?")
        .bind("u1")
        .first<{ id: string; username: string }>();
      assert.deepEqual(row, { id: "u1", username: "alice" });
      assert.equal(
        await db
          .prepare("SELECT username FROM users WHERE id=?")
          .bind("u1")
          .first<string>("username"),
        "alice",
      );
      assert.equal(
        await db.prepare("SELECT id FROM users WHERE id=?").bind("missing").first(),
        null,
      );
      assert.equal(
        await db.prepare("SELECT id FROM users WHERE id=?").bind("missing").first("id"),
        null,
      );

      await db.prepare("INSERT INTO users(id,username) VALUES (?,?)").bind("u2", "bob").run();
      const { results } = await db
        .prepare("SELECT id FROM users ORDER BY username")
        .all<{ id: string }>();
      assert.deepEqual(results, [{ id: "u1" }, { id: "u2" }]);

      // Conditional update reports meta.changes accurately and preserves stale rows.
      const updated = await db
        .prepare("UPDATE users SET auth_version=auth_version+1 WHERE id=? AND auth_version=?")
        .bind("u1", 0)
        .run();
      assert.equal(updated.meta.changes, 1);

      const stale = await db
        .prepare("UPDATE users SET auth_version=auth_version+1 WHERE id=? AND auth_version=?")
        .bind("u1", 0)
        .run();
      assert.equal(stale.meta.changes, 0);
      assert.equal(
        await db
          .prepare("SELECT auth_version FROM users WHERE id=?")
          .bind("u1")
          .first<number>("auth_version"),
        1,
      );
    } finally {
      await dispose();
    }
  });

  it(`${suiteName}: batch commits atomically with RETURNING and rolls back on CHECK/trigger failure`, async () => {
    const { db, dispose } = await setup();
    try {
      await applyMigrations(db as unknown as D1Database);
      // Migration 0004 installs triggers that initialize dav_spaces and the root directory.
      const batchResult = await db.batch<{ id: string; username: string }>([
        db
          .prepare(
            "INSERT INTO users(id,username,quota_bytes) VALUES (?,?,?) RETURNING id,username",
          )
          .bind("u1", "alice", 5),
        db.prepare(
          "INSERT INTO credentials(id,user_id,label,secret_hash,scope_path,permission) VALUES ('c1','u1','dev','hash1','/','read')",
        ),
      ]);
      assert.equal(batchResult.length, 2);
      assert.deepEqual(batchResult[0].results, [{ id: "u1", username: "alice" }]);
      // D1 counts rows mutated by AFTER INSERT triggers inside meta.changes.
      assert.ok(batchResult[0].meta.changes >= 1);
      assert.ok(batchResult[1].meta.changes >= 1);
      const rootId = await db
        .prepare("SELECT id FROM dav_resources WHERE user_id='u1' AND path='/'")
        .first<string>("id");
      assert.ok(rootId);

      // CHECK constraint failure in a later statement must roll back earlier writes.
      await assert.rejects(() =>
        db.batch([
          db
            .prepare(
              "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) VALUES ('f1','u1',?,'/ok.txt','file','u1/k1',2,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','v1')",
            )
            .bind(rootId),
          db.prepare("UPDATE dav_spaces SET revision=-1 WHERE user_id='u1'"),
        ]),
      );
      assert.equal(await db.prepare("SELECT id FROM dav_resources WHERE id='f1'").first(), null);
      assert.equal(
        await db
          .prepare("SELECT used_bytes FROM dav_usage WHERE user_id='u1'")
          .first<number>("used_bytes"),
        0,
      );

      // Quota trigger RAISE(ABORT, 'DAVORA_QUOTA_EXCEEDED') must roll back earlier writes too.
      await assert.rejects(
        () =>
          db.batch([
            db.prepare("UPDATE dav_spaces SET revision=revision+1 WHERE user_id='u1'"),
            db.prepare("UPDATE dav_usage SET quota_start_bytes=used_bytes WHERE user_id='u1'"),
            db
              .prepare(
                "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) VALUES ('f2','u1',?,'/big.txt','file','u1/k2',6,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','v2')",
              )
              .bind(rootId),
            db.prepare("UPDATE dav_usage SET quota_start_bytes=NULL WHERE user_id='u1'"),
          ]),
        /DAVORA_QUOTA_EXCEEDED/,
      );
      assert.equal(
        await db
          .prepare("SELECT revision FROM dav_spaces WHERE user_id='u1'")
          .first<number>("revision"),
        0,
      );
      assert.equal(await db.prepare("SELECT id FROM dav_resources WHERE id='f2'").first(), null);
      assert.equal(
        await db
          .prepare("SELECT quota_start_bytes FROM dav_usage WHERE user_id='u1'")
          .first("quota_start_bytes"),
        null,
      );
    } finally {
      await dispose();
    }
  });
}

export function runObjectStorageContract(
  suiteName: string,
  setup: () => Promise<{ files: ObjectStorage; dispose: () => Promise<void> }>,
  streamSetup: () => Promise<{ files: ObjectStorage; dispose: () => Promise<void> }> = setup,
) {
  it(`${suiteName}: supports put/head/get metadata, empty objects, ranges and idempotent delete`, async () => {
    const { files, dispose } = await setup();
    try {
      assert.equal(await files.head("missing"), null);
      assert.equal(await files.get("missing"), null);

      const emptyMeta = await files.put("empty", new Uint8Array(0), {
        contentType: "application/octet-stream",
      });
      assert.equal(emptyMeta?.size, 0);
      assert.equal(emptyMeta?.contentType, "application/octet-stream");
      const emptyGet = await files.get("empty");
      assert.equal(emptyGet?.size, 0);
      assert.equal(emptyGet?.contentType, "application/octet-stream");
      assert.equal((await emptyGet?.arrayBuffer())?.byteLength, 0);

      const payload = new TextEncoder().encode("0123456789abcdef");
      const meta = await files.put("sample", payload, { contentType: "text/plain; charset=utf-8" });
      assert.equal(meta?.size, payload.byteLength);
      assert.equal(meta?.contentType, "text/plain; charset=utf-8");

      const head = await files.head("sample");
      assert.deepEqual(head, {
        size: payload.byteLength,
        contentType: "text/plain; charset=utf-8",
      });

      const full = await files.get("sample");
      assert.ok(full);
      assert.equal(full.contentType, "text/plain; charset=utf-8");
      assert.equal(await new Response(full.body).text(), "0123456789abcdef");

      const prefix = await files.get("sample", { range: { offset: 0, length: 4 } });
      assert.equal(await new Response(prefix!.body).text(), "0123");
      const middle = await files.get("sample", { range: { offset: 5, length: 5 } });
      assert.equal(await new Response(middle!.body).text(), "56789");
      const suffix = await files.get("sample", { range: { offset: 12, length: 4 } });
      assert.equal(await new Response(suffix!.body).text(), "cdef");

      await files.put("sample", "replacement");
      assert.equal((await files.head("sample"))?.contentType, null);
      assert.equal((await files.get("sample"))?.contentType, null);
      await files.put("keep", "alive");
      await files.put("drop", "gone");
      await files.delete("empty");
      assert.equal(await files.head("empty"), null);
      await files.delete(["drop", "nonexistent"]);
      assert.equal(await files.head("drop"), null);
      assert.equal(await new Response((await files.get("keep"))!.body).text(), "alive");
      await files.probe();
    } finally {
      await dispose();
    }
  });

  it(`${suiteName}: streams known-length bodies and rejects length mismatches`, async () => {
    const { files, dispose } = await streamSetup();
    try {
      assert.equal(files.canStreamKnownLength(), true);
      const data = new Uint8Array(20000);
      for (let i = 0; i < data.byteLength; i++) data[i] = (i * 31 + 7) & 255;
      const meta = await files.putStream("streamed", chunkedStream(data, 4096), data.byteLength, {
        contentType: "application/octet-stream",
      });
      assert.equal(meta?.size, data.byteLength);
      assert.equal(meta?.contentType, "application/octet-stream");
      const stored = await files.get("streamed");
      assert.ok(stored);
      assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), data);

      await assert.rejects(
        () =>
          files.putStream("too-short", chunkedStream(new TextEncoder().encode("short"), 2), 10, {
            contentType: "application/octet-stream",
          }),
        ObjectStreamLengthError,
      );
      await assert.rejects(
        () =>
          files.putStream(
            "too-long",
            chunkedStream(new TextEncoder().encode("longer-than-expected"), 4),
            5,
            { contentType: "application/octet-stream" },
          ),
        ObjectStreamLengthError,
      );
    } finally {
      await dispose();
    }
  });
}
