import { describe, expect, test } from "bun:test";
import {
  addResource,
  categoryOf,
  createMockState,
  listResources,
  relocateResource,
  removeResource,
  renameResource,
  roots,
  sessions,
  systemStatus,
  usage,
  visible,
} from "./mock";

describe("OpenAPI-shaped mock workspace", () => {
  test("administrator sees all real roots and member sees only own + granted roots", () => {
    const s = createMockState();
    expect(roots(s, sessions.admin).map((r) => r.id)).toEqual([
      "r-ryan",
      "r-alex",
      "r-morgan",
      "r-guest",
    ]);
    expect(roots(s, sessions.user).map((r) => r.id)).toEqual(["r-alex", "shared"]);
    expect(listResources(s, sessions.user, "r-ryan", null).items).toEqual([]);
  });
  test("member category results respect grants and do not leak paths", () => {
    const s = createMockState();
    const images = listResources(s, sessions.user, null, "images").items;
    expect(images.map((r) => r.id).sort()).toEqual(["alexphoto", "teamphoto"]);
    expect(images.find((r) => r.id === "teamphoto")?.permission).toBe("read");
    expect(images.find((r) => r.id === "teamphoto")?.path).toBe("/Team photo.jpg");
    expect(images.every((r) => categoryOf(r) === "images")).toBe(true);
  });
  test("read-only grants reject writes and roots cannot be removed", () => {
    const s = createMockState();
    expect(() => addResource(s, sessions.user, "shared", "new")).toThrow();
    expect(() => renameResource(s, sessions.user, "team", "x")).toThrow();
    expect(() => removeResource(s, sessions.user, "r-alex")).toThrow();
  });
  test("create, rename and delete directory with child updates paths", () => {
    let s = addResource(createMockState(), sessions.admin, "r-ryan", "Test");
    const id = s.resources.find((r) => r.name === "Test")!.id;
    s = addResource(s, sessions.admin, id, "example.txt", { size: 12, type: "text/plain" });
    s = renameResource(s, sessions.admin, id, "Renamed");
    expect(s.resources.find((r) => r.name === "example.txt")?.path).toBe(
      "/ryan/Renamed/example.txt",
    );
    s = removeResource(s, sessions.admin, id);
    expect(s.resources.some((r) => r.name === "example.txt")).toBe(false);
  });
  test("same-space copy and move preserve permissions and reject crossing spaces", () => {
    const s = createMockState();
    expect(() => relocateResource(s, sessions.admin, "brand", "r-alex", true)).toThrow();
    const next = relocateResource(s, sessions.admin, "brand", "docs", true);
    expect(next.resources.filter((x) => x.name === "Brand guidelines.pdf")).toHaveLength(2);
    const moved = relocateResource(next, sessions.admin, "cover", "docs", false);
    expect(moved.resources.find((r) => r.id === "cover")?.parentId).toBe("docs");
  });
  test("grant display paths follow stable resource IDs across rename, move and removal", () => {
    const renamed = renameResource(createMockState(), sessions.admin, "shared", "Team");
    expect(renamed.grants.grants.find((g) => g.resourceId === "shared")?.path).toBe("/ryan/Team");
    const moved = relocateResource(renamed, sessions.admin, "shared", "docs", false);
    expect(moved.grants.grants.find((g) => g.resourceId === "shared")?.path).toBe(
      "/ryan/Documents/Team",
    );
    expect(
      listResources(moved, sessions.user, null, null).items.find((r) => r.id === "shared")?.name,
    ).toBe("Team");
    const removed = removeResource(moved, sessions.admin, "shared");
    expect(removed.grants.grants.find((g) => g.resourceId === "shared")?.path).toBeNull();
    expect(roots(removed, sessions.user).some((r) => r.id === "shared")).toBe(false);
  });
  test("mock constraints cover duplicate names and quota without a fixed buffered cap", () => {
    const s = createMockState();
    expect(() => addResource(s, sessions.admin, "r-ryan", "Documents")).toThrow();
    expect(
      addResource(s, sessions.admin, "r-ryan", "large.bin", {
        size: 64 * 1024 * 1024 + 1,
        type: "application/octet-stream",
      }).resources.some((r) => r.name === "large.bin"),
    ).toBe(true);
    expect(() =>
      addResource(s, sessions.admin, "r-ryan", "over-quota.bin", {
        size: 10 * 1024 ** 3,
        type: "application/octet-stream",
      }),
    ).toThrow(/storage space/i);
    expect(() =>
      addResource(s, sessions.user, "r-alex", "over-quota.bin", {
        size: 3 * 1024 ** 3,
        type: "application/octet-stream",
      }),
    ).toThrow(/storage space/i);
  });
  test("system totals and per-user quota follow actual fixtures", () => {
    const s = createMockState();
    const st = systemStatus(s);
    expect(st.totals?.fileCount).toBe(s.resources.filter((r) => r.kind === "file").length);
    const u = usage(s, s.users.users[0]!);
    expect(u.usedBytes).toBeGreaterThan(0);
    expect(u.remainingBytes).toBe(u.quotaBytes! - u.usedBytes);
    expect(
      visible(
        s,
        sessions.user,
        s.resources.find((r) => r.id === "cover")!,
      ),
    ).toBeNull();
  });
});
