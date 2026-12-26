import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { it } from "node:test";
import { connectionIp } from "../src/runtime/proxy.ts";

it("uses only a single client IP supplied by an authenticated HTTPS proxy", () => {
  const secret = "trusted-test-proxy";
  const request = (overrides = {}) =>
    ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        "x-davora-proxy": secret,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "192.0.2.1",
        ...overrides,
      },
    }) as unknown as IncomingMessage;
  assert.equal(connectionIp(request()), "127.0.0.1");
  for (const overrides of [
    { "x-davora-proxy": undefined },
    { "x-davora-proxy": "spoofed-test-proxy" },
    { "x-forwarded-proto": "http" },
    { "x-forwarded-for": "192.0.2.1, 127.0.0.1" },
  ]) {
    assert.equal(connectionIp(request(overrides), secret), null);
  }
  const valid = request();
  assert.equal(connectionIp(valid, secret), "192.0.2.1");
  assert.equal(valid.headers["x-davora-proxy"], undefined);
});
