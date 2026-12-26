import type { Context, Next } from "hono";
import { getRuntime } from "../runtime/context.ts";
import type { MetadataDatabase } from "../storage/types.ts";
import type { AppEnv } from "./middleware.ts";
import { secretHash } from "./credentials.ts";

export type Role = "admin" | "user";
export type WebPrincipal = {
  id: string;
  username: string;
  role: Role;
  authVersion: number;
  sessionHash: string;
};
export const WEB_SESSION = "__Host-davora_session";
export const SESSION_SECONDS = 12 * 60 * 60;
export const sessionToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export const publicAccount = (account: Pick<WebPrincipal, "id" | "username" | "role">) => ({
  id: account.id,
  username: account.username,
  role: account.role,
  capabilities: {
    manageUsers: account.role === "admin",
    manageSystem: account.role === "admin",
    managePublic: account.role === "admin",
    manageFiles: true,
  },
});
export function sessionCookie(c: Context<AppEnv>, token: string, age = SESSION_SECONDS) {
  c.header(
    "Set-Cookie",
    `${WEB_SESSION}=${token}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`,
  );
}
export async function findSession(c: Context<AppEnv>): Promise<WebPrincipal | null> {
  const candidates = (c.req.header("Cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.startsWith(WEB_SESSION + "="));
  if (candidates.length !== 1) return null;
  const token = candidates[0].slice(WEB_SESSION.length + 1);
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  return getRuntime(c)
    .db.prepare(
      "SELECT u.id,u.username,u.role,u.auth_version AS authVersion,s.token_hash AS sessionHash FROM web_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.disabled_at IS NULL AND s.auth_version=u.auth_version",
    )
    .bind(await secretHash(token), Date.now())
    .first<WebPrincipal>();
}
export async function webBoundary(c: Context<AppEnv>, next: Next) {
  c.header("Cache-Control", "no-store");
  const { url, secure } = getRuntime(c).requestOrigin(c.req.raw);
  if (!secure) return c.json({ error: "HTTPS required" }, 400);
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") {
    if (c.req.header("Origin") !== url.origin)
      return c.json({ error: "Same-origin request required" }, 403);
  }
  return next();
}
export async function requireWebSession(c: Context<AppEnv>, next: Next) {
  const principal = await findSession(c);
  if (!principal) return c.json({ error: "Unauthorized" }, 401);
  c.set("webPrincipal", principal);
  return next();
}
export async function requireWebAdmin(c: Context<AppEnv>, next: Next) {
  if (c.get("webPrincipal").role !== "admin") return c.json({ error: "Forbidden" }, 403);
  return next();
}
export async function cleanupAuth(db: MetadataDatabase, time = Date.now()) {
  await db.batch([
    db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").bind(time),
    db.prepare("DELETE FROM auth_attempts WHERE window < ?").bind(Math.floor(time / 60000) - 1),
  ]);
}
