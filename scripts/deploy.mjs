import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";

const config = JSON.parse(readFileSync("wrangler.json", "utf8"));
const database = config.d1_databases[0];
const id = process.env.D1_DATABASE_ID;
if (!id || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || id === database.database_id) {
  throw new Error("Set D1_DATABASE_ID to the production database UUID");
}
database.database_id = id;
const path = "wrangler.production.json";
writeFileSync(path, JSON.stringify(config), { flag: "wx" });
try {
  execFileSync("wrangler", ["deploy", "--config", path, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
} finally {
  unlinkSync(path);
}
