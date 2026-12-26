import type { Context, Next } from "hono";
import type { AccessGuard } from "./resource-access.ts";
import type { WebPrincipal } from "./session.ts";
import {
  authenticateAdministrator,
  authenticateBasic,
  type Administrator,
  type Bindings,
  type Principal,
} from "./credentials.ts";
import { getRuntime } from "../runtime/context.ts";
import type { DavoraRuntime } from "../runtime/types.ts";
import { davPath, destinationPath, withinScope } from "./paths.ts";

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    runtime?: DavoraRuntime;
    principal: Principal;
    resourcePath: string;
    administrator: Administrator;
    webPrincipal: WebPrincipal;
    operationGuard?: AccessGuard;
    previewRequested?: boolean;
    previewEtag?: string;
  };
};
type AppContext = Context<AppEnv>;

const READ_METHODS = new Set(["OPTIONS", "GET", "HEAD", "PROPFIND", "REPORT"]);

function secure(c: AppContext): boolean {
  return getRuntime(c).requestOrigin(c.req.raw).secure;
}

export async function requireDavAccess(c: AppContext, next: Next) {
  if (!secure(c)) return c.json({ error: "HTTPS required" }, 400);
  const runtime = getRuntime(c);
  const principal = await authenticateBasic(runtime.db, c.req.header("Authorization"));
  if (!principal) {
    c.header("WWW-Authenticate", 'Basic realm="Davora", charset="UTF-8"');
    return c.json({ error: "Unauthorized" }, 401);
  }
  const requestUrl = runtime.requestOrigin(c.req.raw).url;
  let path: string;
  let target: string | undefined;
  try {
    path = davPath(requestUrl.pathname);
    if (c.req.method === "COPY" || c.req.method === "MOVE") {
      const destination = c.req.header("Destination");
      if (!destination) return c.json({ error: "Destination required" }, 400);
      target = destinationPath(destination, requestUrl);
    }
  } catch {
    return c.json({ error: "Invalid resource path" }, 400);
  }
  if (!withinScope(path, principal.scope) || (target && !withinScope(target, principal.scope))) {
    return c.json({ error: "Forbidden" }, 403);
  }
  if (
    principal.grantId &&
    ((path === principal.scope && ["DELETE", "MOVE"].includes(c.req.method)) ||
      target === principal.scope)
  )
    return c.json({ error: "Cannot move, delete or replace a grant root" }, 403);
  if (!READ_METHODS.has(c.req.method) && principal.permission !== "write") {
    return c.json({ error: "Forbidden" }, 403);
  }
  c.set("principal", principal);
  c.set("resourcePath", path);
  return next();
}

export async function requireAdministrator(c: AppContext, next: Next) {
  if (!secure(c)) return c.json({ error: "HTTPS required" }, 400);
  const administrator = await authenticateAdministrator(
    getRuntime(c),
    c.req.header("Authorization"),
  );
  if (!administrator) {
    c.header("WWW-Authenticate", 'Bearer realm="Davora administration"');
    return c.json({ error: "Unauthorized" }, 401);
  }
  c.set("administrator", administrator);
  return next();
}
