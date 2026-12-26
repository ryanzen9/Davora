import type { CloudflareBindings } from "../runtime/cloudflare.ts";
import type { DavoraRuntime } from "../runtime/types.ts";
import type { MetadataDatabase } from "../storage/types.ts";

export type Permission = "read" | "write" | "manage";
export type Bindings = CloudflareBindings;

export interface Principal {
  id: string;
  userId: string;
  accountId?: string;
  scopeResourceId?: string | null;
  grantId?: string | null;
  username: string;
  label: string;
  scope: string;
  permission: Permission;
}
export type Administrator = { kind: "root" } | { kind: "scoped"; principal: Principal };

const TOKEN_FORMAT = /^dv_[a-f0-9]{64}$/;
const USERNAME_FORMAT = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export function validUsername(username: unknown): username is string {
  return typeof username === "string" && USERNAME_FORMAT.test(username);
}

export function validPermission(permission: unknown): permission is Permission {
  return permission === "read" || permission === "write" || permission === "manage";
}

export function mintSecret(): string {
  const random = crypto.getRandomValues(new Uint8Array(32));
  return "dv_" + Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export async function secretHash(secret: string): Promise<string> {
  const bytes = await digest(secret);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function equalSecrets(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i];
  return different === 0;
}

export function parseBasic(
  header: string | undefined,
): { username: string; secret: string } | null {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header ?? "");
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]), (character) => character.charCodeAt(0));
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const separator = decoded.indexOf(":");
    if (separator < 1) return null;
    const username = decoded.slice(0, separator);
    const secret = decoded.slice(separator + 1);
    return validUsername(username) && TOKEN_FORMAT.test(secret) ? { username, secret } : null;
  } catch {
    return null;
  }
}

export async function findPrincipal(
  db: MetadataDatabase,
  secret: string,
): Promise<Principal | null> {
  if (!TOKEN_FORMAT.test(secret)) return null;
  return db
    .prepare(
      "SELECT id,user_id AS userId,account_id AS accountId,username,label,scope,permission,scope_resource_id AS scopeResourceId,grant_id AS grantId FROM dav_credential_access WHERE secret_hash=?",
    )
    .bind(await secretHash(secret))
    .first<Principal>();
}

export async function authenticateBasic(
  db: MetadataDatabase,
  header: string | undefined,
): Promise<Principal | null> {
  const basic = parseBasic(header);
  if (!basic) return null;
  const principal = await findPrincipal(db, basic.secret);
  return principal?.username === basic.username && principal.permission !== "manage"
    ? principal
    : null;
}

export async function authenticateAdministrator(
  runtime: Pick<DavoraRuntime, "db" | "adminToken">,
  header: string | undefined,
): Promise<Administrator | null> {
  const match = /^Bearer ([^\s]+)$/i.exec(header ?? "");
  if (!match) return null;
  const token = match[1];
  const root = runtime.adminToken;
  if (root && root.length >= 32 && (await equalSecrets(token, root))) return { kind: "root" };
  const principal = await findPrincipal(runtime.db, token);
  return principal?.permission === "manage" ? { kind: "scoped", principal } : null;
}
