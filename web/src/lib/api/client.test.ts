import { describe, expect, test } from "bun:test";
import { ApiError, expectData, expectOk, expectRawOk } from "./client";
import { formatDateTime, parseServerDate } from "../format";

describe("live management API client contract", () => {
  test("accepts JSON and empty success separately", () => {
    expect(
      expectData({ response: new Response(null, { status: 200 }), data: { user: "account" } }),
    ).toEqual({ user: "account" });
    expect(() => expectOk({ response: new Response(null, { status: 204 }) })).not.toThrow();
    expect(() => expectData({ response: new Response(null, { status: 204 }) })).toThrow(ApiError);
  });
  test("maps version conflicts to safe refresh guidance and never accepts failed status", () => {
    expect(() =>
      expectOk({ response: new Response(null, { status: 412 }), error: { error: "Stale" } }),
    ).toThrow("Refresh");
    expect(() =>
      expectOk({ response: new Response(null, { status: 403 }), error: { error: "Forbidden" } }),
    ).toThrow("permission");
    expect(() =>
      expectData({
        response: new Response(null, { status: 507 }),
        error: { error: "Quota exceeded" },
      }),
    ).toThrow("Quota exceeded");
  });
  test("handles successful raw transfer and JSON failure", async () => {
    await expect(expectRawOk(new Response(null, { status: 201 }))).resolves.toBeUndefined();
    await expect(
      expectRawOk(
        new Response(JSON.stringify({ error: "Upload too large" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    ).rejects.toThrow("Upload too large");
  });
  test("distinguishes application JSON failures from platform HTML or empty 413", async () => {
    const appError = await expectRawOk(
      Response.json(
        { error: "Upload exceeds the 64 MiB buffered limit", code: "upload_limit_buffered" },
        { status: 413 },
      ),
    ).catch((error: unknown) => error);
    expect(appError).toMatchObject({
      status: 413,
      code: "upload_limit_buffered",
      detail: "Upload exceeds the 64 MiB buffered limit",
      serverError: true,
    });
    for (const response of [
      new Response("<html>413</html>", {
        status: 413,
        headers: { "Content-Type": "text/html" },
      }),
      new Response(null, { status: 413 }),
    ]) {
      const error = await expectRawOk(response).catch((failure: unknown) => failure);
      expect(error).toMatchObject({
        status: 413,
        code: null,
        detail: null,
        serverError: false,
      });
    }
  });
  test("SQLite date strings are interpreted as UTC, not device local time", () => {
    expect(parseServerDate("2026-12-24 12:30:00").toISOString()).toBe("2026-12-24T12:30:00.000Z");
    expect(formatDateTime("2026-12-24 12:30:00")).toContain("12:30");
    expect(formatDateTime("invalid")).toBe("—");
  });
});
