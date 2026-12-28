import { Hono, type Context } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { MetadataDatabase } from "../storage/types.ts";
import type { AppEnv } from "./middleware.ts";
import { validUsername, secretHash } from "./credentials.ts";
import { hashPassword, verifyPassword, validPassword } from "./passwords.ts";
import { readObject } from "./admin.ts";
import { systemAdmin, systemPersonal } from "../api/system.ts";
import { publicAdmin, publicApi } from "../api/public-files.ts";
import { resources } from "../api/resources.ts";
import { grants, roots } from "./grants.ts";
import { accounts } from "./accounts.ts";
import { migrationAdmin } from "../migration/api.ts";
import { personalCredentials, adminCredentials } from "./web-credentials.ts";
import {
  type Role,
  sessionToken,
  SESSION_SECONDS,
  sessionCookie,
  requireWebSession,
  publicAccount,
  webBoundary,
} from "./session.ts";

type Account = {
  id: string;
  username: string;
  role: Role;
  authVersion: number;
  passwordHash: string | null;
  disabledAt: string | null;
};
const ACCOUNT_COLUMNS =
  "id,username,role,auth_version AS authVersion,password_hash AS passwordHash,disabled_at AS disabledAt";
const setupDone = (db: MetadataDatabase) =>
  db.prepare("SELECT id FROM instance_setup WHERE id=1").first();
const unauthorized = (c: Context<AppEnv>) => c.json({ error: "Invalid username or password" }, 401);

async function allowAttempt(c: Context<AppEnv>, purpose: string, username: string) {
  const runtime = getRuntime(c);
  const ip = runtime.requestOrigin(c.req.raw).clientIp;
  const window = Math.floor(Date.now() / 60000);
  const keys = await Promise.all([
    secretHash(purpose + ":ip:" + ip),
    secretHash(purpose + ":user:" + ip + ":" + username),
  ]);
  const results = await runtime.db.batch<{ attempts: number }>(
    keys.map((key) =>
      runtime.db
        .prepare(
          "INSERT INTO auth_attempts(bucket,window,attempts) VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN window=excluded.window THEN min(attempts+1,21) ELSE 1 END,window=excluded.window RETURNING attempts",
        )
        .bind(key, window),
    ),
  );
  return (
    (results[0].results[0]?.attempts ?? 21) <= 20 && (results[1].results[0]?.attempts ?? 21) <= 6
  );
}
function limited(c: Context<AppEnv>) {
  c.header("Retry-After", "60");
  return c.json({ error: "Too many attempts" }, 429);
}

export const web = new Hono<AppEnv>();
web.onError((error, c) => {
  if (String(error).includes("DAVORA_MIGRATION_FROZEN"))
    return c.json({ error: "Writes are paused for migration", code: "migration_frozen" }, 423);
  return c.json({ error: "Service unavailable" }, 503);
});
web.use("*", webBoundary);
web.get("/setup/status", async (c) =>
  c.json({ initialized: !!(await setupDone(getRuntime(c).db)) }),
);
web.post("/setup", async (c) => {
  const db = getRuntime(c).db;
  if (await setupDone(db)) return c.json({ error: "Instance already initialized" }, 409);
  const body = await readObject(c);
  if (!body || !validUsername(body.username) || !validPassword(body.password))
    return c.json(
      { error: "Invalid username or password (minimum 12 characters, maximum 256 UTF-8 bytes)" },
      400,
    );
  if (!(await allowAttempt(c, "setup", body.username))) return limited(c);
  const account = { id: crypto.randomUUID(), username: body.username, role: "admin" as const };
  const passwordHash = await hashPassword(body.password);
  const token = sessionToken();
  try {
    await db.batch([
      db
        .prepare("INSERT INTO users(id,username,role,password_hash) VALUES (?,?,'admin',?)")
        .bind(account.id, account.username, passwordHash),
      db.prepare("INSERT INTO instance_setup(id,initial_admin_id) VALUES (1,?)").bind(account.id),
      db
        .prepare(
          "INSERT INTO web_sessions(token_hash,user_id,auth_version,expires_at) VALUES (?,?,0,?)",
        )
        .bind(await secretHash(token), account.id, Date.now() + SESSION_SECONDS * 1000),
    ]);
  } catch (error) {
    if (await setupDone(db)) return c.json({ error: "Instance already initialized" }, 409);
    if (await db.prepare("SELECT id FROM users WHERE username=?").bind(account.username).first())
      return c.json({ error: "Username already exists" }, 409);
    throw error;
  }
  sessionCookie(c, token);
  return c.json({ user: publicAccount(account) }, 201);
});
web.post("/auth/login", async (c) => {
  const body = await readObject(c);
  if (!body || !validUsername(body.username) || !validPassword(body.password))
    return unauthorized(c);
  if (!(await allowAttempt(c, "login", body.username))) return limited(c);
  const db = getRuntime(c).db;
  const account = await db
    .prepare("SELECT " + ACCOUNT_COLUMNS + " FROM users WHERE username=?")
    .bind(body.username)
    .first<Account>();
  const matches = await verifyPassword(body.password, account?.passwordHash ?? null);
  if (!account || account.disabledAt || !matches) {
    await db
      .prepare(
        "INSERT INTO audit_events(kind,subject_type,subject_id,subject_user_id) VALUES('auth.login_failed','user',?,?)",
      )
      .bind(account?.id ?? null, account?.id ?? null)
      .run();
    return unauthorized(c);
  }
  const token = sessionToken();
  const tokenHash = await secretHash(token);
  const [result] = await db.batch([
    db
      .prepare(
        "INSERT INTO web_sessions(token_hash,user_id,auth_version,expires_at) SELECT ?,id,auth_version,? FROM users WHERE id=? AND disabled_at IS NULL AND auth_version=?",
      )
      .bind(tokenHash, Date.now() + SESSION_SECONDS * 1000, account.id, account.authVersion),
    db
      .prepare(
        "INSERT INTO audit_events(kind,actor_id,subject_type,subject_id,subject_user_id) SELECT 'auth.login',user_id,'user',user_id,user_id FROM web_sessions WHERE token_hash=?",
      )
      .bind(tokenHash),
  ]);
  if (!result.meta.changes) return unauthorized(c);
  sessionCookie(c, token);
  return c.json({ user: publicAccount(account) });
});
web.get("/auth/me", requireWebSession, (c) =>
  c.json({ user: publicAccount(c.get("webPrincipal")) }),
);
web.post("/auth/logout", requireWebSession, async (c) => {
  const actor = c.get("webPrincipal");
  const db = getRuntime(c).db;
  await db.batch([
    db
      .prepare(
        "INSERT INTO audit_events(kind,actor_id,subject_type,subject_id,subject_user_id) SELECT 'auth.logout',user_id,'user',user_id,user_id FROM web_sessions WHERE token_hash=?",
      )
      .bind(actor.sessionHash),
    db.prepare("DELETE FROM web_sessions WHERE token_hash=?").bind(actor.sessionHash),
  ]);
  sessionCookie(c, "", 0);
  return c.body(null, 204);
});
web.patch("/auth/password", requireWebSession, async (c) => {
  const body = await readObject(c);
  const principal = c.get("webPrincipal");
  if (!body || !validPassword(body.currentPassword) || !validPassword(body.newPassword))
    return c.json({ error: "Invalid password" }, 400);
  if (!(await allowAttempt(c, "password", principal.username))) return limited(c);
  const db = getRuntime(c).db;
  const hash = await db
    .prepare("SELECT password_hash FROM users WHERE id=?")
    .bind(principal.id)
    .first<string>("password_hash");
  if (!(await verifyPassword(body.currentPassword, hash))) return unauthorized(c);
  const nextHash = await hashPassword(body.newPassword);
  const result = await db
    .prepare(
      "UPDATE users SET password_hash=?, auth_version=auth_version+1 WHERE id=? AND auth_version=? AND disabled_at IS NULL AND EXISTS(SELECT 1 FROM web_sessions WHERE token_hash=? AND expires_at>?)",
    )
    .bind(nextHash, principal.id, principal.authVersion, principal.sessionHash, Date.now())
    .run();
  if (!result.meta.changes) return c.json({ error: "Session expired or account changed" }, 409);
  sessionCookie(c, "", 0);
  return c.body(null, 204);
});

// Public read-only routes use no browser session and must be mounted before
// the root-mounted session middleware below.
web.route("/public", publicApi);

web.route("/admin/migration", migrationAdmin);
web.route("/admin", accounts);
web.route("/admin", adminCredentials);
web.route("/", personalCredentials);

web.route("/admin", grants);
web.route("/", roots);

web.route("/", resources);

web.route("/admin", systemAdmin);
web.route("/", systemPersonal);

web.route("/admin", publicAdmin);
