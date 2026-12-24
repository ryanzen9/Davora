import type { Grant, ResourceRoot, SessionUser, User } from "@/lib/api/types";

export type DirectoryChoice = { id: string; path: string; permission: "read" | "write" };
export type DirectoryRoot = Pick<ResourceRoot, "id" | "name" | "permission"> & { path?: string };

/** Administrators see all roots, but may issue a credential only for the target account's own root or active grants. */
export function credentialRoots(
  roots: ResourceRoot[],
  session: SessionUser,
  user?: User,
  grants: Grant[] = [],
): DirectoryRoot[] {
  if (!user && session.role !== "admin") return roots;
  const username = user?.username ?? session.username;
  const eligible: DirectoryRoot[] = roots.filter((r) => r.name === username);
  if (user) {
    for (const g of grants) {
      if (g.userId !== user.id || g.revokedAt || g.path === null) continue;
      eligible.push({
        id: g.resourceId,
        name: g.path,
        path: `Shared: ${g.path} (${g.ownerId?.slice(0, 8) ?? "owner unavailable"})`,
        permission: g.permission,
      });
    }
  }
  return eligible.filter((r, i) => eligible.findIndex((x) => x.id === r.id) === i);
}

export const passwordValid = (value: string) =>
  value.length >= 12 && new TextEncoder().encode(value).length <= 256;
export function scopedPermission(rootPermission: "read" | "write", requested: "read" | "write") {
  return rootPermission === "read" ? "read" : requested;
}
