import { describe, expect, test } from "bun:test";
import { ApiError } from "@/lib/api/client";
import type { SystemStatus } from "@/lib/api/types";
import { auditPageKey, readSystemStatus, systemStatusKey } from "./system-api";

const healthy: SystemStatus = {
  status: "ok",
  apiVersion: "v1",
  storage: { metadata: "ok", content: "ok" },
  totals: { users: 1, activeUsers: 1, initialized: 1, usedBytes: 0, fileCount: 0 },
};

describe("system status contract", () => {
  test("accepts healthy response and actual totals", () => {
    expect(
      readSystemStatus({ response: new Response(null, { status: 200 }), data: healthy }),
    ).toEqual(healthy);
  });
  test("preserves degraded availability with unavailable metadata and null totals from the 503 body", () => {
    const degraded: SystemStatus = {
      ...healthy,
      status: "degraded",
      storage: { metadata: "unavailable", content: "ok" },
      totals: null,
    };
    expect(
      readSystemStatus({ response: new Response(null, { status: 503 }), error: degraded }),
    ).toEqual(degraded);
  });
  test("preserves degraded status when only R2 fails and SQL totals remain available", () => {
    const degraded: SystemStatus = {
      ...healthy,
      status: "degraded",
      storage: { metadata: "ok", content: "unavailable" },
    };
    expect(
      readSystemStatus({ response: new Response(null, { status: 503 }), error: degraded }).totals,
    ).toEqual(healthy.totals);
  });
  test("ordinary unavailable errors and forbidden requests remain failures", () => {
    expect(() =>
      readSystemStatus({
        response: new Response(null, { status: 503 }),
        error: { error: "Unavailable" },
      }),
    ).toThrow(ApiError);
    expect(() =>
      readSystemStatus({
        response: new Response(null, { status: 403 }),
        error: { error: "Forbidden" },
      }),
    ).toThrow(ApiError);
    expect(() => readSystemStatus({ response: new Response(null, { status: 200 }) })).toThrow(
      ApiError,
    );
  });
  test("cache keys isolate status and individual audit cursors by session", () => {
    expect(systemStatusKey("admin1")).not.toEqual(systemStatusKey("admin2"));
    expect(auditPageKey("admin1", null)).not.toEqual(auditPageKey("admin1", "5"));
    expect(auditPageKey("admin1", "5")).not.toEqual(auditPageKey("admin2", "5"));
  });
});
