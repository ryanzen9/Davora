import { ApiError, api, expectData, expectOk } from "@/lib/api/client";
import type { AdminPublicFile, Resource } from "@/lib/api/types";

export const publicFilesQueryKey = (sessionId: string) =>
  ["session", sessionId, "admin", "public-files"] as const;

export async function fetchPublicFilePage(
  cursor: string | undefined,
  signal?: AbortSignal,
  limit = 50,
) {
  return expectData(
    await api.GET("/admin/public-files", {
      params: { query: { limit, ...(cursor ? { cursor } : {}) } },
      signal,
    }),
  );
}

export async function collectPublishedResourceIds(
  fetchPage: (
    cursor: string | undefined,
  ) => Promise<{ files: { resourceId: string }[]; nextCursor: string | null }>,
): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    for (const file of page.files) ids.add(file.resourceId);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return ids;
}

export async function fetchAllPublishedResourceIds(signal?: AbortSignal): Promise<Set<string>> {
  return collectPublishedResourceIds(
    async (cursor) => await fetchPublicFilePage(cursor, signal, 100),
  );
}

export async function publishPublicFile(resourceId: string): Promise<AdminPublicFile> {
  return expectData(
    await api.POST("/admin/public-files", {
      params: { header: { Origin: window.location.origin } },
      body: { resourceId },
    }),
  ).publicFile;
}

export type PublishBatchResult = {
  published: string[];
  alreadyPublic: string[];
  remaining: string[];
  failure: { id: string; error: unknown } | null;
};

export async function publishPublicFileBatch(
  ids: string[],
  publish: (resourceId: string) => Promise<unknown> = publishPublicFile,
): Promise<PublishBatchResult> {
  const remaining = new Set(ids);
  const published: string[] = [];
  const alreadyPublic: string[] = [];
  let failure: PublishBatchResult["failure"] = null;
  for (const id of remaining) {
    try {
      await publish(id);
      remaining.delete(id);
      published.push(id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        remaining.delete(id);
        alreadyPublic.push(id);
        continue;
      }
      failure = { id, error };
      break;
    }
  }
  return { published, alreadyPublic, remaining: [...remaining], failure };
}

export async function unpublishPublicFile(id: string): Promise<void> {
  expectOk(
    await api.DELETE("/admin/public-files/{id}", {
      params: { path: { id }, header: { Origin: window.location.origin } },
    }),
  );
}

export function absolutePublicUrl(path: string, origin: string): string {
  return new URL(path, origin).href;
}

export function publicShareEndpoints(shareId: string, kind: "file" | "directory") {
  const url = `/api/v1/public/files/${encodeURIComponent(shareId)}`;
  return {
    url,
    contentUrl: kind === "file" ? `${url}/content` : null,
    entriesUrl: kind === "directory" ? `${url}/entries` : null,
  };
}

export function fileTypeLabel(
  file: Pick<AdminPublicFile, "name" | "kind" | "contentType">,
): string {
  if (file.kind === "directory") return "Folder";
  const leaf = file.name.split("/").at(-1) ?? file.name;
  const extension = leaf.includes(".") ? leaf.split(".").pop() : null;
  return extension ? extension.toUpperCase() : (file.contentType?.split(";")[0] ?? "File");
}

export type CatalogPage = {
  directory: Resource | null;
  breadcrumbs?: { id: string; name: string }[];
  items: Resource[];
  nextCursor: string | null;
};
