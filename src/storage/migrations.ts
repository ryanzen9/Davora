import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

export const migrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));

export function migrationNames(directory = migrationsDir) {
  return readdirSync(directory)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
}

// D1 batch needs one statement per entry. Let SQLite find the boundaries,
// replaying the schema in memory so later statements can be prepared.
export function readD1Migrations(directory = migrationsDir) {
  const schema = new DatabaseSync(":memory:");
  try {
    return migrationNames(directory).map((name) => {
      let sql = readFileSync(join(directory, name), "utf8").trim();
      const statements: string[] = [];
      while (sql && !/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/.test(sql)) {
        const statement = schema.prepare(sql);
        const source = statement.sourceSQL;
        if (!source || !sql.startsWith(source)) throw Error("Cannot parse migration " + name);
        statement.run();
        statements.push(source);
        sql = sql.slice(source.length).trim();
      }
      if (schema.prepare("PRAGMA foreign_key_check").get())
        throw Error("Foreign key check failed in " + name);
      return { name, statements };
    });
  } finally {
    schema.close();
  }
}
