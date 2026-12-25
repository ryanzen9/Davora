import test from "node:test";
import assert from "node:assert/strict";
import { target, provision, publish } from "../scripts/deploy.mjs";
import { localDatabaseId } from "../cloudflare.config.ts";

const id = "12345678-1234-4321-8031-123456789abc";
const env = {
  DAVORA_WORKER: "studio",
  DAVORA_CUSTOM_DOMAIN: "studio.example.org",
  DAVORA_ORIGIN: "https://studio.example.org",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "mock",
};
const t = target(env);
const first = {
  "workers get studio": null,
  "d1 list --name studio": [],
  "r2 buckets get studio-files": null,
  "d1 create --name studio": { uuid: id },
  "r2 buckets create --name studio-files": {},
  "r2 buckets domains managed get studio-files": { enabled: false },
  "r2 buckets domains custom list --bucket-name studio-files": { domains: [] },
};
function fake(responses) {
  return (...args) => {
    const command = args.join(" ");
    assert.ok(Object.hasOwn(responses, command), "Unexpected: " + command);
    return responses[command];
  };
}
test("deployment rejects local IDs, bad origins and absent credentials", () => {
  assert.throws(
    () => target({ ...env, DAVORA_CUSTOM_DOMAIN: "other.example.org" }),
    /CUSTOM_DOMAIN/,
  );
  for (const D1_DATABASE_ID of [localDatabaseId, "invalid", "00000000-0000-0000-0000-000000000000"])
    assert.throws(() => target({ ...env, D1_DATABASE_ID }), /UUID|DATABASE_ID/);
  assert.throws(
    () => target({ ...env, DAVORA_ORIGIN: "https://other.team.workers.dev" }),
    /mismatch/,
  );
  assert.throws(() => target({ ...env, CLOUDFLARE_API_TOKEN: "" }), /API_TOKEN/);
});
test("creation requires opt-in and never adopts names or ignores permission errors", () => {
  assert.equal(provision(t, true, fake(first)), id);
  assert.throws(() => provision(t, false, fake(first)), /--create/);
  assert.throws(
    () => provision(t, true, fake({ ...first, "d1 list --name studio": [{ name: "studio" }] })),
    /already/,
  );
  assert.throws(
    () =>
      provision(t, true, () => {
        throw Error("403");
      }),
    /403/,
  );
  assert.throws(
    () =>
      provision(
        t,
        true,
        fake({ ...first, "r2 buckets domains managed get studio-files": { enabled: true } }),
      ),
    /private/,
  );
});
test("redeploy checks active bindings and performs no creates", () => {
  const run = fake({
    "workers get studio": { name: "studio" },
    "workers deployments list --worker studio": [{ versions: [{ version_id: "v1" }] }],
    "workers versions get v1 --worker studio": {
      bindings: [
        { name: "DB", type: "d1", id },
        { name: "FILES", type: "r2_bucket", bucket_name: t.bucket },
      ],
    },
    ["d1 get " + id]: { uuid: id, name: t.db },
    "r2 buckets get studio-files": { name: t.bucket },
    "r2 buckets domains managed get studio-files": { enabled: false },
    "r2 buckets domains custom list --bucket-name studio-files": { domains: [] },
  });
  assert.equal(provision(t, true, run), id);
  assert.throws(() => provision({ ...t, bucket: "other" }, false, run), /mismatch/);
  assert.throws(() => provision({ ...t, id: id.replace("1", "2") }, false, run), /mismatch/);
});
test("failed or pending migrations block publication", () => {
  let count = 0;
  const deploy = () => count++;
  assert.throws(
    () =>
      publish(
        id,
        () => {
          throw Error("migration failed");
        },
        deploy,
      ),
    /migration failed/,
  );
  assert.throws(() => publish(id, () => ["pending"], deploy), /pending/);
  assert.equal(count, 0);
  const calls = [];
  publish(
    id,
    (...args) => {
      calls.push(args[2]);
      return [];
    },
    deploy,
  );
  assert.deepEqual(calls, ["apply", "list"]);
  assert.equal(count, 1);
});

test("interactive login must be explicitly enabled and match the account", () => {
  const local = { ...env, CLOUDFLARE_API_TOKEN: "", DAVORA_USE_CF_LOGIN: "1" };
  const login = {
    authenticated: true,
    tokenValid: true,
    accounts: [{ id: env.CLOUDFLARE_ACCOUNT_ID }],
  };
  assert.equal(
    target(local, fake({ "auth whoami --json": login })).account,
    env.CLOUDFLARE_ACCOUNT_ID,
  );
  assert.throws(() => target(local, () => ({ ...login, accounts: [] })), /requested account/);
  assert.throws(() => target(local, () => ({ ...login, tokenValid: false })), /requested account/);
  assert.throws(() => target({ ...env, DAVORA_ACCESS_ID: "incomplete" }), /both Access/);
});
