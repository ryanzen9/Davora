import { Buffer } from "node:buffer";

import { scrypt, timingSafeEqual } from "node:crypto";

const N = 32768;
const r = 8;
const p = 3;
const LENGTH = 32;
const FORMAT = /^scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/;
export const validPassword = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 12 && new TextEncoder().encode(value).length <= 256;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, LENGTH, { N, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  return `scrypt$${N}$${r}$${p}$${salt.toString("hex")}$${(await derive(password, salt)).toString("hex")}`;
}

// Unknown accounts still incur the same KDF cost and receive the same error.
const DUMMY = "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(64);
export async function verifyPassword(password: string, encoded: string | null): Promise<boolean> {
  const match = FORMAT.exec(encoded ?? "");
  const [, salt, expected] = match ?? FORMAT.exec(DUMMY)!;
  const actual = await derive(password, Buffer.from(salt, "hex"));
  return timingSafeEqual(actual, Buffer.from(expected, "hex")) && !!match;
}
