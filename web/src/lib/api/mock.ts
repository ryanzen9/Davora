import type { components, paths } from "./schema";

export type Resource = components["schemas"]["Resource"];
export type ResourceList = components["schemas"]["ResourceList"];
export type ResourceRoot = components["schemas"]["ResourceRoot"];
export type SessionUser = components["schemas"]["SessionUser"];
export type User = components["schemas"]["User"];
export type Usage = components["schemas"]["Usage"];
export type SystemStatus = components["schemas"]["SystemStatus"];
export type Credential = components["schemas"]["CredentialListItem"];
export type Grant = components["schemas"]["GrantListItem"];
export type AuditEvent = components["schemas"]["AuditEvent"];
type UserPage = paths["/admin/users"]["get"]["responses"][200]["content"]["application/json"];
type AuditPage = paths["/admin/audit"]["get"]["responses"][200]["content"]["application/json"];
type GrantPage =
  paths["/admin/users/{id}/grants"]["get"]["responses"][200]["content"]["application/json"];
type CredentialPage =
  paths["/admin/users/{id}/credentials"]["get"]["responses"][200]["content"]["application/json"];
export type Category = "images" | "videos" | "documents" | "other";
export type Sort = "name" | "size" | "modifiedAt";
const date = "2026-12-24T12:30:00Z";
const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T09:42:00Z`;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
export const sessions = {
  admin: {
    id: "u-ryan",
    username: "ryan",
    role: "admin",
    capabilities: { manageUsers: true, manageSystem: true, managePublic: true, manageFiles: true },
  },
  user: {
    id: "u-alex",
    username: "alex",
    role: "user",
    capabilities: {
      manageUsers: false,
      manageSystem: false,
      managePublic: false,
      manageFiles: true,
    },
  },
} satisfies Record<SessionUser["role"], SessionUser>;

export interface MockState {
  resources: Resource[];
  users: UserPage;
  grants: GrantPage;
  credentials: CredentialPage;
  audit: AuditPage;
  quotas: Record<string, number | null>;
}

function item(
  id: string,
  parentId: string | null,
  name: string,
  path: string,
  contentType: string | null = null,
  size = 0,
  modifiedAt = date,
): Resource {
  return {
    id,
    parentId,
    name,
    path,
    kind: contentType ? "file" : "directory",
    size,
    contentType,
    modifiedAt,
    createdAt: day(12),
    etag: `"mock-${id}"`,
    permission: "write",
  };
}

export function createMockState(): MockState {
  const resources = [
    item("r-ryan", null, "ryan", "/ryan"),
    item("r-alex", null, "alex", "/alex"),
    item("r-morgan", null, "morgan", "/morgan"),
    item("r-guest", null, "guest", "/guest"),
    item("design", "r-ryan", "Design", "/ryan/Design"),
    item("docs", "r-ryan", "Documents", "/ryan/Documents"),
    item("photos", "r-ryan", "Photography", "/ryan/Photography"),
    item("projects", "r-ryan", "Projects", "/ryan/Projects"),
    item("shared", "r-ryan", "Shared workspace", "/ryan/Shared workspace"),
    item(
      "architecture",
      "r-ryan",
      "Architecture.pdf",
      "/ryan/Architecture.pdf",
      "application/pdf",
      Math.floor(2.4 * MiB),
      day(24),
    ),
    item("readme", "r-ryan", "README.md", "/ryan/README.md", "text/markdown", 4096, day(24)),
    item("notes", "docs", "Notes.txt", "/ryan/Documents/Notes.txt", "text/plain", 512, day(24)),
    item(
      "recording",
      "projects",
      "Ambient take.mp3",
      "/ryan/Projects/Ambient take.mp3",
      "audio/mpeg",
      3 * MiB,
      day(23),
    ),
    item(
      "walkthrough",
      "r-ryan",
      "Workspace walkthrough.mp4",
      "/ryan/Workspace walkthrough.mp4",
      "video/mp4",
      12 * MiB,
      day(23),
    ),
    item(
      "archive",
      "r-ryan",
      "Assets.zip",
      "/ryan/Assets.zip",
      "application/zip",
      8 * MiB,
      day(20),
    ),
    item(
      "brand",
      "design",
      "Brand guidelines.pdf",
      "/ryan/Design/Brand guidelines.pdf",
      "application/pdf",
      3 * MiB,
      day(22),
    ),
    item(
      "cover",
      "design",
      "Cover.png",
      "/ryan/Design/Cover.png",
      "image/png",
      820 * 1024,
      day(24),
    ),
    item(
      "brief",
      "docs",
      "Product brief.md",
      "/ryan/Documents/Product brief.md",
      "text/markdown",
      12000,
      day(22),
    ),
    item(
      "invoice",
      "docs",
      "Invoice.pdf",
      "/ryan/Documents/Invoice.pdf",
      "application/pdf",
      102400,
      day(21),
    ),
    item(
      "mountains",
      "photos",
      "Mountains.jpg",
      "/ryan/Photography/Mountains.jpg",
      "image/jpeg",
      4 * MiB,
      day(24),
    ),
    item(
      "studio",
      "photos",
      "Studio.jpg",
      "/ryan/Photography/Studio.jpg",
      "image/jpeg",
      3 * MiB,
      day(20),
    ),
    item("davora", "projects", "Davora", "/ryan/Projects/Davora"),
    item(
      "plan",
      "davora",
      "Roadmap.md",
      "/ryan/Projects/Davora/Roadmap.md",
      "text/markdown",
      9600,
      day(24),
    ),
    item(
      "team",
      "shared",
      "Team notes.pdf",
      "/ryan/Shared workspace/Team notes.pdf",
      "application/pdf",
      250000,
      day(23),
    ),
    item(
      "teamphoto",
      "shared",
      "Team photo.jpg",
      "/ryan/Shared workspace/Team photo.jpg",
      "image/jpeg",
      3 * MiB,
      day(22),
    ),
    item("alexdocs", "r-alex", "Documents", "/alex/Documents"),
    item(
      "alexnote",
      "alexdocs",
      "Meeting notes.md",
      "/alex/Documents/Meeting notes.md",
      "text/markdown",
      5400,
      day(23),
    ),
    item("alexphoto", "r-alex", "Desktop.png", "/alex/Desktop.png", "image/png", 2 * MiB, day(24)),
    item(
      "morfile",
      "r-morgan",
      "Portfolio.pdf",
      "/morgan/Portfolio.pdf",
      "application/pdf",
      5 * MiB,
      day(21),
    ),
  ] satisfies Resource[];
  const users = {
    users: [
      { id: "u-ryan", username: "ryan", role: "admin", createdAt: day(12), disabledAt: null },
      { id: "u-alex", username: "alex", role: "user", createdAt: day(16), disabledAt: null },
      { id: "u-morgan", username: "morgan", role: "user", createdAt: day(18), disabledAt: null },
      { id: "u-guest", username: "guest", role: "user", createdAt: day(20), disabledAt: day(23) },
    ],
    nextCursor: null,
  } satisfies UserPage;
  const grants = {
    grants: [
      {
        id: "grant-1",
        userId: "u-alex",
        resourceId: "shared",
        permission: "read",
        createdAt: day(20),
        revokedAt: null,
        ownerId: "u-ryan",
        path: "/ryan/Shared workspace",
      },
      {
        id: "grant-2",
        userId: "u-morgan",
        resourceId: "design",
        permission: "write",
        createdAt: day(21),
        revokedAt: null,
        ownerId: "u-ryan",
        path: "/ryan/Design",
      },
    ],
    nextCursor: null,
  } satisfies GrantPage;
  const credentials = {
    credentials: [
      {
        id: "cred-1",
        userId: "u-ryan",
        scope: "/",
        label: "Mac Studio",
        permission: "write",
        createdAt: day(14),
        revokedAt: null,
        resourceId: "r-ryan",
        grantId: null,
        active: 1,
      },
      {
        id: "cred-2",
        userId: "u-ryan",
        scope: "/Documents",
        label: "MacBook",
        permission: "read",
        createdAt: day(18),
        revokedAt: null,
        resourceId: "docs",
        grantId: null,
        active: 1,
      },
      {
        id: "cred-3",
        userId: "u-alex",
        scope: "/",
        label: "Finder",
        permission: "write",
        createdAt: day(19),
        revokedAt: null,
        resourceId: "r-alex",
        grantId: null,
        active: 1,
      },
    ],
    nextCursor: null,
  } satisfies CredentialPage;
  const audit = {
    events: [
      {
        id: 5,
        kind: "auth.login",
        actorId: "u-ryan",
        subjectType: "user",
        subjectId: "u-ryan",
        subjectUserId: "u-ryan",
        createdAt: date,
      },
      {
        id: 4,
        kind: "user.disabled",
        actorId: null,
        subjectType: "user",
        subjectId: "u-guest",
        subjectUserId: "u-guest",
        createdAt: day(23),
      },
      {
        id: 3,
        kind: "grant.created",
        actorId: null,
        subjectType: "grant",
        subjectId: "grant-2",
        subjectUserId: "u-morgan",
        createdAt: day(21),
      },
      {
        id: 2,
        kind: "grant.created",
        actorId: null,
        subjectType: "grant",
        subjectId: "grant-1",
        subjectUserId: "u-alex",
        createdAt: day(20),
      },
      {
        id: 1,
        kind: "credential.created",
        actorId: null,
        subjectType: "credential",
        subjectId: "cred-3",
        subjectUserId: "u-alex",
        createdAt: day(19),
      },
    ],
    nextCursor: null,
  } satisfies AuditPage;
  return {
    resources,
    users,
    grants,
    credentials,
    audit,
    quotas: { "u-ryan": 10 * GiB, "u-alex": 2 * GiB, "u-morgan": null, "u-guest": GiB },
  };
}

export function ancestors(state: MockState, id: string): Resource[] {
  const result: Resource[] = [];
  let current = state.resources.find((r) => r.id === id);
  while (current) {
    result.unshift(current);
    current = state.resources.find((r) => r.id === current?.parentId);
  }
  return result;
}
export function roots(state: MockState, session: SessionUser): ResourceRoot[] {
  const own = state.resources
    .filter(
      (r) => r.parentId === null && (session.role === "admin" || r.id === `r-${session.username}`),
    )
    .map((r) => ({
      id: r.id,
      name: r.name,
      kind: "directory" as const,
      permission: r.permission,
      grantId: null,
    }));
  if (session.role === "admin") return own;
  return [
    ...own,
    ...state.grants.grants
      .filter((g) => g.userId === session.id && !g.revokedAt)
      .flatMap((g) => {
        const r = state.resources.find((r) => r.id === g.resourceId);
        return r
          ? [
              {
                id: r.id,
                name: r.name,
                kind: "directory" as const,
                permission: g.permission,
                grantId: g.id,
              },
            ]
          : [];
      }),
  ];
}
export function visible(
  state: MockState,
  session: SessionUser,
  resource: Resource,
): Resource | null {
  if (session.role === "admin") return resource;
  const chain = ancestors(state, resource.id);
  const matched = roots(state, session).find((root) => chain.some((r) => r.id === root.id));
  if (!matched) return null;
  const at = chain.findIndex((r) => r.id === matched.id);
  const path =
    "/" +
    chain
      .slice(at + 1)
      .map((r) => r.name)
      .join("/");
  return {
    ...resource,
    parentId: at === chain.length - 1 ? null : resource.parentId,
    path,
    permission: matched.permission,
  };
}
export function categoryOf(r: Resource): Category | null {
  if (r.kind !== "file") return null;
  if (r.contentType?.startsWith("image/")) return "images";
  if (r.contentType?.startsWith("video/")) return "videos";
  if (
    r.contentType?.startsWith("text/") ||
    r.contentType === "application/pdf" ||
    /\.(docx?|xlsx?|pptx?|odt)$/i.test(r.name)
  )
    return "documents";
  return "other";
}
export function listResources(
  state: MockState,
  session: SessionUser,
  parentId: string | null,
  category: Category | null,
  sort: Sort = "name",
  order: "asc" | "desc" = "asc",
): ResourceList {
  const parent = state.resources.find((r) => r.id === parentId);
  const directory = parent ? visible(state, session, parent) : null;
  if (parentId && (!directory || directory.kind !== "directory"))
    return { directory: null, breadcrumbs: [], items: [], nextCursor: null };
  const rootIds = new Set(roots(state, session).map((r) => r.id));
  const items = state.resources.flatMap((r) => {
    const scoped = visible(state, session, r);
    if (!scoped) return [];
    if (
      category
        ? categoryOf(scoped) === category
        : parentId
          ? r.parentId === parentId
          : rootIds.has(r.id)
    )
      return [scoped];
    return [];
  });
  items.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind === "directory"
        ? -1
        : 1
      : (order === "asc" ? 1 : -1) *
        (sort === "size"
          ? a.size - b.size
          : sort === "modifiedAt"
            ? a.modifiedAt.localeCompare(b.modifiedAt)
            : a.name.localeCompare(b.name)),
  );
  return {
    directory,
    breadcrumbs: parentId
      ? ancestors(state, parentId)
          .filter((r) => visible(state, session, r))
          .map(({ id, name }) => ({ id, name }))
      : [],
    items,
    nextCursor: null,
  };
}
export function usage(state: MockState, user: User): Usage {
  const files = state.resources.filter(
    (r) => r.kind === "file" && ancestors(state, r.id)[0]?.id === `r-${user.username}`,
  );
  const usedBytes = files.reduce((sum, r) => sum + r.size, 0);
  const quotaBytes = state.quotas[user.id] ?? null;
  return {
    userId: user.id,
    usedBytes,
    fileCount: files.length,
    quotaBytes,
    remainingBytes: quotaBytes === null ? null : Math.max(0, quotaBytes - usedBytes),
  };
}
export function systemStatus(state: MockState): SystemStatus {
  const files = state.resources.filter((r) => r.kind === "file");
  return {
    status: "ok",
    apiVersion: "v1",
    storage: { metadata: "ok", content: "ok" },
    totals: {
      users: state.users.users.length,
      activeUsers: state.users.users.filter((u) => !u.disabledAt).length,
      initialized: 1,
      usedBytes: files.reduce((sum, r) => sum + r.size, 0),
      fileCount: files.length,
    },
  };
}
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const unit = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 3);
  return `${new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(n / 1024 ** unit)} ${["B", "KB", "MB", "GB"][unit]}`;
}
export const formatDate = (value: string) =>
  new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(value));
export function addResource(
  state: MockState,
  session: SessionUser,
  parentId: string,
  name: string,
  file?: { size: number; type: string },
): MockState {
  const parent = state.resources.find((r) => r.id === parentId);
  if (
    !parent ||
    parent.kind !== "directory" ||
    visible(state, session, parent)?.permission !== "write"
  )
    throw new Error("This location is read-only.");
  if (!name.trim() || name.includes("/") || name === "." || name === "..")
    throw new Error("Enter a valid name.");
  if (state.resources.some((r) => r.parentId === parentId && r.name === name))
    throw new Error("That name already exists.");
  const root = ancestors(state, parentId)[0];
  const owner = state.users.users.find((u) => `r-${u.username}` === root?.id);
  if (owner && file) {
    const current = usage(state, owner);
    if (
      current.quotaBytes !== null &&
      file.size > 0 &&
      current.usedBytes + file.size > current.quotaBytes
    )
      throw new Error(
        "Not enough storage space. Free up space or ask an administrator to increase the quota.",
      );
  }
  return {
    ...state,
    resources: [
      ...state.resources,
      item(
        crypto.randomUUID(),
        parentId,
        name,
        `${parent.path}/${name}`,
        file ? file.type || "application/octet-stream" : null,
        file?.size ?? 0,
        new Date().toISOString(),
      ),
    ],
  };
}
// Grants bind stable resource IDs; their displayed paths must follow moves/renames.
function withResources(state: MockState, resources: Resource[]): MockState {
  const byId = new Map(resources.map((r) => [r.id, r]));
  return {
    ...state,
    resources,
    grants: {
      ...state.grants,
      grants: state.grants.grants.map((g) => {
        const resource = byId.get(g.resourceId);
        return resource ? { ...g, path: resource.path } : { ...g, path: null, ownerId: null };
      }),
    },
  };
}
export function renameResource(
  state: MockState,
  session: SessionUser,
  id: string,
  name: string,
): MockState {
  const r = state.resources.find((r) => r.id === id);
  if (
    !r ||
    !r.parentId ||
    visible(state, session, r)?.permission !== "write" ||
    visible(state, session, r)?.parentId === null
  )
    throw new Error("This item cannot be renamed.");
  if (!name.trim() || name.includes("/") || name === "." || name === "..")
    throw new Error("Enter a valid name.");
  if (state.resources.some((x) => x.id !== id && x.parentId === r.parentId && x.name === name))
    throw new Error("That name already exists.");
  const path = r.path.slice(0, r.path.lastIndexOf("/") + 1) + name;
  return withResources(
    state,
    state.resources.map((x) =>
      x.id === id
        ? {
            ...x,
            name,
            path,
            modifiedAt: new Date().toISOString(),
            etag: `"mock-${crypto.randomUUID()}"`,
          }
        : x.path.startsWith(r.path + "/")
          ? { ...x, path: path + x.path.slice(r.path.length) }
          : x,
    ),
  );
}
export function removeResource(state: MockState, session: SessionUser, id: string): MockState {
  const r = state.resources.find((r) => r.id === id);
  if (
    !r ||
    !r.parentId ||
    visible(state, session, r)?.permission !== "write" ||
    visible(state, session, r)?.parentId === null
  )
    throw new Error("This item cannot be removed.");
  const removed = new Set(
    state.resources.filter((x) => x.id === id || x.path.startsWith(r.path + "/")).map((x) => x.id),
  );
  return withResources(
    state,
    state.resources.filter((x) => !removed.has(x.id)),
  );
}
export function relocateResource(
  state: MockState,
  session: SessionUser,
  id: string,
  parentId: string,
  copy: boolean,
): MockState {
  const r = state.resources.find((x) => x.id === id),
    parent = state.resources.find((x) => x.id === parentId);
  if (
    !r ||
    !parent ||
    !r.parentId ||
    visible(state, session, r)?.parentId === null ||
    !visible(state, session, r) ||
    (!copy && visible(state, session, r)?.permission !== "write") ||
    parent.kind !== "directory" ||
    visible(state, session, parent)?.permission !== "write"
  )
    throw new Error("This operation is not allowed.");
  if (ancestors(state, id)[0]?.id !== ancestors(state, parentId)[0]?.id)
    throw new Error("Cross-user space moves and copies are not supported.");
  if (parentId === id || parent.path.startsWith(r.path + "/"))
    throw new Error("A folder cannot be moved into itself.");
  if (state.resources.some((x) => x.parentId === parentId && x.name === r.name))
    throw new Error("That name already exists at the destination.");
  const branch = state.resources.filter((x) => x.id === id || x.path.startsWith(r.path + "/"));
  const ids = new Map(branch.map((x) => [x.id, copy ? crypto.randomUUID() : x.id]));
  const path = `${parent.path}/${r.name}`,
    modifiedAt = new Date().toISOString();
  const changed = branch.map((x) => ({
    ...x,
    id: ids.get(x.id)!,
    parentId: x.id === id ? parentId : ids.get(x.parentId!)!,
    path: path + x.path.slice(r.path.length),
    modifiedAt,
    etag: `"mock-${crypto.randomUUID()}"`,
  }));
  return withResources(state, [
    ...(copy ? state.resources : state.resources.filter((x) => !ids.has(x.id))),
    ...changed,
  ]);
}
