import { readD1Migrations } from "../src/storage/migrations.ts";

const migrations = readD1Migrations();

export async function applyMigrations(db: D1Database, through = migrations.length, from = 0) {
  for (const { statements } of migrations.slice(from, through)) {
    await db.batch(statements.map((s) => db.prepare(s)));
  }
}
