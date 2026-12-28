import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDiskObjectStorage, DiskPathError } from "../src/storage/disk.ts";
import { applySqliteMigrations, openSqliteDatabase } from "../src/storage/sqlite.ts";
import { runMetadataDatabaseContract, runObjectStorageContract } from "./contracts/storage.ts";

runMetadataDatabaseContract("Standalone SQLite adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-sqlite-contract-"));
  const db = openSqliteDatabase(join(dir, "db", "davora.sqlite"));
  return {
    db,
    async dispose() {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
});

runObjectStorageContract("Standalone disk adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-disk-contract-"));
  const files = createDiskObjectStorage({
    filesDir: join(dir, "files"),
    tempDir: join(dir, "tmp"),
  });
  return {
    files,
    async dispose() {
      await rm(dir, { recursive: true, force: true });
    },
  };
});

it("SQLite migrator initializes an empty database, upgrades an older schema, and is idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-sqlite-migrate-"));
  const dbPath = join(dir, "database", "davora.sqlite");
  try {
    // Empty initialization through migration 5.
    let db = openSqliteDatabase(dbPath);
    const initial = applySqliteMigrations(db, { through: 5 });
    assert.equal(initial.applied.length, 5);
    assert.equal(initial.total, 5);
    await db.prepare("INSERT INTO users(id,username) VALUES ('old','old')").run();
    const rootId = await db
      .prepare("SELECT id FROM dav_resources WHERE user_id='old' AND path='/'")
      .first<string>("id");
    assert.ok(rootId);
    await db
      .prepare(
        "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) VALUES ('f-old','old',?,'/legacy.txt','file','old/legacy',42,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','v1')",
      )
      .bind(rootId)
      .run();
    db.close();

    // Reopen and upgrade through all migrations.
    db = openSqliteDatabase(dbPath);
    const upgraded = applySqliteMigrations(db);
    assert.deepEqual(upgraded.applied, [
      "0006_system.sql",
      "0007_lock_owner.sql",
      "0008_public_files.sql",
      "0009_migration_state.sql",
    ]);
    assert.equal(
      await db
        .prepare("SELECT used_bytes FROM dav_usage WHERE user_id='old'")
        .first<number>("used_bytes"),
      42,
    );
    assert.equal(
      await db
        .prepare("SELECT file_count FROM dav_usage WHERE user_id='old'")
        .first<number>("file_count"),
      1,
    );
    db.close();

    // Repeated startup applies nothing.
    db = openSqliteDatabase(dbPath);
    const repeat = applySqliteMigrations(db);
    assert.deepEqual(repeat.applied, []);
    assert.equal(repeat.total, 9);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("disk storage rejects path traversal, reserved prefixes, and symlink escapes; handles EXDEV and stale temp cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "davora-disk-security-"));
  const filesDir = join(dir, "files");
  const tempDir = join(dir, "tmp");
  const outsideDir = join(dir, "outside");
  try {
    const fsPromises = await import("node:fs/promises");
    await fsPromises.mkdir(outsideDir, { recursive: true });
    const secretPath = join(outsideDir, "secret.txt");
    await writeFile(secretPath, "top-secret");

    const storage = createDiskObjectStorage({ filesDir, tempDir });

    for (const badKey of [
      "",
      "../secret.txt",
      "a/../../secret.txt",
      "/abs/path",
      "trailing/",
      "a//b",
      "a\\b",
      "a/./b",
      "bad\0key",
      ".tmp/escape",
      ".meta/escape",
    ]) {
      await assert.rejects(() => storage.get(badKey), DiskPathError, badKey);
      await assert.rejects(() => storage.head(badKey), DiskPathError, badKey);
      await assert.rejects(() => storage.put(badKey, "x"), DiskPathError, badKey);
      await assert.rejects(() => storage.delete(badKey), DiskPathError, badKey);
    }

    // Plant a file symlink and a directory symlink pointing outside filesDir.
    await fsPromises.mkdir(join(filesDir, "u1"), { recursive: true });
    await symlink(secretPath, join(filesDir, "u1", "link-file"));
    await symlink(outsideDir, join(filesDir, "escape-dir"));

    for (const escaped of ["u1/link-file", "escape-dir/secret.txt"]) {
      await assert.rejects(() => storage.get(escaped), DiskPathError, escaped);
      await assert.rejects(() => storage.head(escaped), DiskPathError, escaped);
      await assert.rejects(() => storage.put(escaped, "overwrite"), DiskPathError, escaped);
      await assert.rejects(() => storage.delete(escaped), DiskPathError, escaped);
    }
    assert.equal(await readFile(secretPath, "utf8"), "top-secret");

    // Cross-volume EXDEV fallback copies, fsyncs, renames cleanly and leaves no temp file.
    const exdevStorage = createDiskObjectStorage({
      filesDir,
      tempDir,
      async renameHook() {
        const error = new Error("cross-device link") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      },
    });
    const meta = await exdevStorage.put("u2/exdev-object", "cross-volume-data", {
      contentType: "text/plain",
    });
    assert.equal(meta?.size, "cross-volume-data".length);
    const loaded = await exdevStorage.get("u2/exdev-object");
    assert.equal(await new Response(loaded!.body).text(), "cross-volume-data");
    assert.equal(loaded?.contentType, "text/plain");
    assert.deepEqual(await readdir(tempDir), []);

    // Stale temporary files are swept while unrelated files are untouched.
    await writeFile(join(tempDir, ".upload-stale-1.tmp"), "partial");
    await writeFile(join(tempDir, ".upload-stale-2.meta.tmp"), "{}");
    await writeFile(join(tempDir, "keep-me.txt"), "ok");
    const stageDir = join(filesDir, ".stage");
    await writeFile(join(stageDir, ".upload-interrupted.tmp"), "partial");
    await symlink(secretPath, join(stageDir, ".upload-link.tmp"));
    await assert.rejects(storage.put(".stage/object", "x"), DiskPathError);
    const removed = await storage.cleanStaleTempFiles();
    assert.deepEqual(await readdir(stageDir), [".upload-link.tmp"]);
    assert.equal(await storage.cleanStaleTempFiles(), 0);
    const download = loaded!.body;
    await Promise.resolve();
    await download.cancel();
    assert.equal(removed, 3);
    assert.deepEqual(await readdir(tempDir), ["keep-me.txt"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
