import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";

// Trigger bodies have internal semicolons. Explicit boundaries in the trigger
// migration let the D1 proxy run each complete SQL statement unchanged.
export async function applyMigrations(db: D1Database, through = 8, from = 0) {
  for (const name of [
    "0001_auth.sql",
    "0002_resources.sql",
    "0003_changes.sql",
    "0004_accounts.sql",
    "0005_grants.sql",
    "0006_system.sql",
    "0007_lock_owner.sql",
    "0008_public_files.sql",
  ].slice(from, through)) {
    const sql = readFileSync(new NodeURL("../migrations/" + name, import.meta.url), "utf8");
    const statements = (
      name === "0003_changes.sql" ||
      name === "0004_accounts.sql" ||
      name === "0005_grants.sql" ||
      name === "0006_system.sql" ||
      name === "0008_public_files.sql"
        ? sql.split("-- davora-statement")
        : sql.split(";")
    )
      .map((s) => s.trim())
      .filter(Boolean);
    await db.batch(statements.map((s) => db.prepare(s)));
  }
}
