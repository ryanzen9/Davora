import { describe, expect, test } from "bun:test";
import { credentialRoots, passwordValid, scopedPermission } from "./scope";
import type { Grant, ResourceRoot, SessionUser, User } from "@/lib/api/types";
const roots: ResourceRoot[] = [
  { id: "r-admin", name: "admin", kind: "directory", permission: "write", grantId: null },
  { id: "r-alex", name: "alex", kind: "directory", permission: "write", grantId: null },
  { id: "r-other", name: "other", kind: "directory", permission: "write", grantId: null },
];
const admin: SessionUser = {
  id: "a",
  username: "admin",
  role: "admin",
  capabilities: { manageUsers: true, manageSystem: true, managePublic: true, manageFiles: true },
};
const user: User = {
  id: "u",
  username: "alex",
  role: "user",
  createdAt: "2026-01-01",
  disabledAt: null,
};
const grant: Grant = {
  id: "g1",
  userId: "u",
  resourceId: "folder",
  ownerId: "a",
  path: "/docs",
  permission: "read",
  createdAt: "2026-01-01",
  revokedAt: null,
};
describe("Credential scope and input validation", () => {
  test("admin personal root excludes other user spaces", () =>
    expect(credentialRoots(roots, admin).map((r) => r.id)).toEqual(["r-admin"]));
  test("admin credential targets own user and only active grants, not all admin-visible roots", () => {
    const candidates = credentialRoots(roots, admin, user, [
      grant,
      { ...grant, id: "g2", resourceId: "revoked", revokedAt: "2026-01-02" },
      { ...grant, id: "g3", resourceId: "missing", path: null },
      { ...grant, id: "g4", resourceId: "wrong-user", userId: "another" },
    ]);
    expect(candidates.map((r) => r.id)).toEqual(["r-alex", "folder"]);
    expect(candidates[1]?.permission).toBe("read");
  });
  test("ordinary personal roots come from server visible roots", () => {
    const member: SessionUser = {
      id: "u",
      username: "alex",
      role: "user",
      capabilities: {
        manageUsers: false,
        manageSystem: false,
        managePublic: false,
        manageFiles: true,
      },
    };
    const visible = [roots[1]!, { ...roots[0]!, grantId: "g1", permission: "read" as const }];
    expect(credentialRoots(visible, member)).toEqual(visible);
  });
  test("read-only scope cannot mint or browse as write", () => {
    expect(scopedPermission("read", "write")).toBe("read");
    expect(scopedPermission("write", "write")).toBe("write");
  });
  test("password bounds match actual API length and UTF-8 limit", () => {
    expect(passwordValid("short")).toBe(false);
    expect(passwordValid("abcdefgh1234")).toBe(true);
    expect(passwordValid("😀".repeat(64))).toBe(true);
    expect(passwordValid("😀".repeat(65))).toBe(false);
  });
});
