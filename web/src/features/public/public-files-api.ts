import { api, expectData, expectOk } from "@/lib/api/client";
import type { AdminPublicFile, Resource } from "@/lib/api/types";

export const publicFilesQueryKey = (sessionId: string) =>
  ["session", sessionId, "admin", "public-files"] as const;

export async function fetchPublicFilePage(cursor: string | undefined, signal?: AbortSignal) {
  return expectData(
    await api.GET("/admin/public-files", {
      params: { query: { limit: 50, ...(cursor ? { cursor } : {}) } },
      signal,
    }),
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

export function fileTypeLabel(file: Pick<AdminPublicFile, "name" | "contentType">): string {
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
