import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { terminate } from "../scripts/workerd/stop.mjs";
import { readD1Migrations } from "../src/storage/migrations.ts";
import { applySqliteMigrations, openSqliteDatabase } from "../src/storage/sqlite.ts";

const entry = resolve("scripts/workerd/start.mjs");
it("reports invalid workerd settings before accessing build or certificate files", () => {
  for (const [env, pattern] of [
    [{}, /Both DAVORA_TLS_CERT and DAVORA_TLS_KEY/],
    [{ DAVORA_TLS_CERT: "missing" }, /Both DAVORA_TLS_CERT and DAVORA_TLS_KEY/],
    ...["NaN", "-1", "1.5", "65536"].map((DAVORA_PORT) => [
      { DAVORA_PORT, DAVORA_TLS_CERT: "missing", DAVORA_TLS_KEY: "missing" },
      /Invalid DAVORA_PORT/,
    ]),
  ]) {
    const result = spawnSync(process.execPath, [entry], { env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
  }
});

it("produces matching SQLite and D1 statements with quoted semicolons and triggers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "davora-sql-"));
  const sqlite = openSqliteDatabase(":memory:"),
    batch = openSqliteDatabase(":memory:");
  t.after(async () => {
    sqlite.close();
    batch.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "01_invalid.sql"), "INVALID SQL");
  await writeFile(
    join(dir, "0001_fixture.sql"),
    `
    CREATE TABLE t (value TEXT);
    CREATE TRIGGER log AFTER INSERT ON t WHEN NEW.value='a;b' BEGIN
      INSERT INTO t VALUES ('c;d');
      INSERT INTO t VALUES ('e;f');
    END;
    INSERT INTO t VALUES ('a;b'); -- trailing comment
  `,
  );
  const migrations = readD1Migrations(dir);
  assert.deepEqual(
    migrations.map((m) => m.name),
    applySqliteMigrations(sqlite, { migrationsDir: dir }).applied,
  );
  assert.equal(migrations[0].statements.length, 3);
  await batch.batch(migrations[0].statements.map((sql) => batch.prepare(sql)));
  const rows = (db) => db.raw.prepare("SELECT value FROM t ORDER BY rowid").all();
  assert.deepEqual(rows(batch), rows(sqlite));
});

it(
  "escalates shutdown when a child ignores SIGTERM",
  { skip: process.platform === "win32", timeout: 5000 },
  async (t) => {
    const child = spawn(process.execPath, [
      "-e",
      'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000); console.log("ready")',
    ]);
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    await terminate(child, 50);
    assert.equal(child.signalCode, "SIGKILL");
  },
);

it(
  "stops a running migration before serve and removes the temporary build",
  { skip: process.platform === "win32", timeout: 10000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "davora-stop-"));
    const output = join(cwd, ".cloudflare/output/v1/workers/default");
    const bin = join(cwd, "node_modules/.bin");
    const temp = join(cwd, "tmp");
    t.after(() => rm(cwd, { recursive: true, force: true }));
    for (const path of [output, bin, temp]) await mkdir(path, { recursive: true });
    await writeFile(
      join(output, "worker.config.json"),
      JSON.stringify({
        manifest: { mainModule: "index.js" },
        env: { DB: { type: "d1" }, FILES: { type: "r2" } },
      }),
    );
    await writeFile(join(bin, "workerd"), '#!/bin/sh\necho "$1 $$"\nexec sleep 30\n', {
      mode: 0o755,
    });
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
      ],
      { cwd, stdio: "ignore" },
    );
    const child = spawn(process.execPath, [entry], {
      cwd,
      env: {
        PATH: process.env.PATH,
        TMPDIR: temp,
        DAVORA_TLS_CERT: "cert.pem",
        DAVORA_TLS_KEY: "key.pem",
      },
    });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [line] = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => {
        throw Error(stderr);
      }),
    ]);
    const [phase, pid] = String(line).trim().split(" ");
    assert.equal(phase, "test");
    const exit = once(child, "exit");
    child.kill("SIGINT");
    assert.deepEqual(await exit, [0, null]);
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
    assert.deepEqual(await readdir(temp), []);
  },
);
