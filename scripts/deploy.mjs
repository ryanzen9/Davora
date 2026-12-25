import { execFileSync } from "node:child_process";
import { localDatabaseId } from "../cloudflare.config.ts";

const id = process.env.D1_DATABASE_ID;
if (
  !id ||
  !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ||
  id === localDatabaseId ||
  id === "00000000-0000-0000-0000-000000000000"
) {
  throw new Error("Set D1_DATABASE_ID to the production database UUID");
}
execFileSync("cf", ["deploy", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, DAVORA_DEPLOY_DB: id },
});
