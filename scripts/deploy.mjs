import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { localDatabaseId } from "../cloudflare.config.ts";

function check(ok, message) {
  if (!ok) throw Error(message);
}
function uuid(id) {
  check(
    typeof id === "string" &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) &&
      id !== localDatabaseId &&
      !/^0{8}-(0000-){3}0{12}$/.test(id),
    "Invalid remote D1_DATABASE_ID",
  );
  return id;
}

export function target(env, run = cf) {
  const {
    DAVORA_WORKER: worker,
    DAVORA_ORIGIN: origin,
    CLOUDFLARE_ACCOUNT_ID: account,
    D1_DATABASE_ID: id,
  } = env;
  const db = env.DAVORA_DB_NAME || worker,
    bucket = env.DAVORA_BUCKET || worker + "-files";
  check(
    /^[a-f0-9]{32}$/i.test(account || "") &&
      (env.CLOUDFLARE_API_TOKEN || env.DAVORA_USE_CF_LOGIN === "1"),
    "Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
  );
  if (!env.CLOUDFLARE_API_TOKEN) {
    const login = run("auth", "whoami", "--json");
    check(
      login.authenticated && login.tokenValid && login.accounts.some((a) => a.id === account),
      "cf login cannot access the requested account",
    );
  }
  check(
    Boolean(env.DAVORA_ACCESS_ID) === Boolean(env.DAVORA_ACCESS_SECRET),
    "Supply both Access credentials",
  );
  check(
    worker && [worker, db, bucket].every((n) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(n)),
    "Invalid DAVORA_WORKER, DAVORA_DB_NAME or DAVORA_BUCKET",
  );
  check(
    /^https:\/\/[a-z0-9.-]+$/.test(origin) && new URL(origin).origin === origin,
    "Set DAVORA_ORIGIN to an HTTPS origin without a trailing slash",
  );
  const host = new URL(origin).hostname;
  if (host.endsWith(".workers.dev")) {
    check(
      !env.DAVORA_CUSTOM_DOMAIN && host.split(".").length === 4 && host.split(".")[0] === worker,
      "Worker URL mismatch",
    );
  } else {
    check(
      host === env.DAVORA_CUSTOM_DOMAIN && host.includes("."),
      "Confirm DAVORA_CUSTOM_DOMAIN matches DAVORA_ORIGIN",
    );
  }
  if (id) uuid(id);
  return { worker, db, bucket, origin, account, id };
}

// Treat only a confirmed HTTP 404 as absence. Never infer absence from an auth error.
function cf(...args) {
  try {
    const out = execFileSync("cf", args, {
      encoding: "utf8",
      env: { ...process.env, CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out);
  } catch (error) {
    const line = error.stderr?.split("\n").find((l) => l.startsWith('{"error"'));
    const detail = line && JSON.parse(line).error;
    if (
      detail?.status === 404 &&
      (args.slice(0, 2).join(" ") === "workers get" ||
        args.slice(0, 3).join(" ") === "r2 buckets get")
    )
      return null;
    throw Error("cf " + args.join(" ") + ": " + (detail?.message || error.message));
  }
}

export function provision(t, create, run = cf) {
  const { worker, db, bucket } = t;
  const current = run("workers", "get", worker);
  let id = t.id;
  if (current !== null) {
    check(current.name === worker, "Worker name mismatch");
    const list = run("workers", "deployments", "list", "--worker", worker);
    const versions = (list.deployments ?? list)[0]?.versions;
    check(versions?.length === 1 && versions[0].version_id, "Expected one active Worker version");
    const { bindings } = run(
      "workers",
      "versions",
      "get",
      versions[0].version_id,
      "--worker",
      worker,
    );
    const binding = bindings.find((b) => b.name === "DB" && b.type === "d1");
    const active = binding?.database_id ?? binding?.id;
    check(
      uuid(active) &&
        (!id || id === active) &&
        bindings.some(
          (b) => b.type === "r2_bucket" && b.name === "FILES" && b.bucket_name === bucket,
        ),
      "Live DB/FILES binding mismatch",
    );
    id = active;
  }
  if (id) {
    const found = run("d1", "get", id);
    check(found?.uuid === id && found.name === db, "D1 UUID/name mismatch");
    check(run("r2", "buckets", "get", bucket)?.name === bucket, "R2 bucket mismatch");
  } else {
    check(create, "New Worker requires --create or an explicit D1_DATABASE_ID and existing bucket");
    check(
      !run("d1", "list", "--name", db).some((d) => d.name === db) &&
        run("r2", "buckets", "get", bucket) === null,
      "Name already in use. Verify resources and supply D1_DATABASE_ID to reuse.",
    );
    id = uuid(run("d1", "create", "--name", db).uuid);
    console.log("Created D1", db, id);
    run("r2", "buckets", "create", "--name", bucket);
  }
  const managed = run("r2", "buckets", "domains", "managed", "get", bucket);
  const custom = run("r2", "buckets", "domains", "custom", "list", "--bucket-name", bucket);
  check(
    managed.enabled === false && (custom.domains ?? custom).length === 0,
    "FILES must be private",
  );
  return id;
}

export function publish(
  id,
  run = cf,
  deploy = () => execFileSync("cf", ["deploy", "--prebuilt"], { stdio: "inherit" }),
) {
  run("d1", "migrations", "apply", uuid(id));
  const pending = run("d1", "migrations", "list", id);
  check(Array.isArray(pending) && !pending.length, "D1 migrations still pending");
  deploy();
}

async function verify(origin) {
  const access = process.env.DAVORA_ACCESS_ID
    ? {
        "CF-Access-Client-Id": process.env.DAVORA_ACCESS_ID,
        "CF-Access-Client-Secret": process.env.DAVORA_ACCESS_SECRET,
      }
    : {};
  for (const path of ["/ping", "/api/v1/setup/status", "/"]) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(origin + path, {
          redirect: "error",
          signal: AbortSignal.timeout(8000),
          headers: { ...access, Accept: path === "/" ? "text/html" : "*/*" },
        });
        const body = await response.text();
        check(
          response.status === 200 &&
            (path === "/ping"
              ? body === "pong"
              : path === "/"
                ? body.includes('id="root"')
                : typeof JSON.parse(body).initialized === "boolean"),
          "Unexpected response",
        );
        break;
      } catch (error) {
        if (attempt === 5)
          throw Error("Deployed but check failed: " + origin + path + " (check Access and DNS)", {
            cause: error,
          });
        await delay(2000);
      }
    }
  }
  console.log("Verified ping, setup status and homepage");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  check(
    args.length === 0 || (args.length === 1 && ["--dry-run", "--create"].includes(args[0])),
    "Usage: bun run deploy [--dry-run | --create]",
  );
  if (process.env.WORKERS_CI === "1" && args.length === 0) {
    execFileSync("bun", ["run", "deploy:button"], { stdio: "inherit" });
    process.exit(0);
  }
  const dry = args[0] === "--dry-run";
  const t = dry ? null : target(process.env);
  const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { stdio: "inherit", env });
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["run", "web:build"]);
  run("bun", ["run", "build:worker"]);
  run("cf", ["deploy", "--prebuilt", "--dry-run"]);
  if (t) {
    console.log("Target", t.account, t.worker, t.db, t.bucket, t.origin);
    const id = provision(t, args[0] === "--create");
    run("cf", ["build"], {
      ...process.env,
      DAVORA_BUILD_TARGET: "remote",
      DAVORA_DEPLOY_DB: id,
      DAVORA_DB_NAME: t.db,
      DAVORA_BUCKET: t.bucket,
    });
    const config = JSON.parse(
      readFileSync(".cloudflare/output/v1/workers/default/worker.config.json", "utf8"),
    );
    check(
      config.name === t.worker &&
        config.env.DB.id === id &&
        config.env.DB.name === t.db &&
        config.env.FILES.name === t.bucket,
      "Build output binding mismatch",
    );
    run("cf", ["deploy", "--prebuilt", "--dry-run"]);
    publish(id);
    await verify(t.origin);
  }
}
