import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

// Compose always uses TLS, including the hop from an existing reverse proxy.
// The proxy must preserve the public Host and replace (not append) the IP.
export function connectionIp(req: IncomingMessage, secret?: string): string | null {
  if (!secret) return req.socket.remoteAddress ?? "local";
  const token = req.headers["x-davora-proxy"];
  const ip = req.headers["x-forwarded-for"];
  if (
    typeof token !== "string" ||
    Buffer.byteLength(token) !== Buffer.byteLength(secret) ||
    !timingSafeEqual(Buffer.from(token), Buffer.from(secret)) ||
    req.headers["x-forwarded-proto"] !== "https" ||
    typeof ip !== "string" ||
    !isIP(ip)
  )
    return null;
  delete req.headers["x-davora-proxy"];
  return ip;
}
