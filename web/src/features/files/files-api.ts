import { api, expectData, expectOk, expectRawOk } from "@/lib/api/client";
import type { Category, Resource, Sort } from "@/lib/api/types";

export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
export const PAGE_SIZE = 50;
export const resourceQueryKey = (sessionId: string) => ["session", sessionId, "resources"] as const;
export function categoryOf(resource: Resource): Category | null {
  if (resource.kind !== "file") return null;
  const type = resource.contentType?.split(";")[0].trim().toLowerCase() ?? "";
  const name = resource.name.toLowerCase();
  if (type.startsWith("image/")) return "images";
  if (type.startsWith("video/")) return "videos";
  if (
    type.startsWith("text/") ||
    [
      "application/pdf",
      "application/msword",
      "application/vnd.ms-excel",
      "application/vnd.ms-powerpoint",
      "application/rtf",
      "application/json",
      "application/xml",
    ].includes(type) ||
    type.startsWith("application/vnd.openxmlformats-officedocument.") ||
    type.startsWith("application/vnd.oasis.opendocument.")
  )
    return "documents";
  if (/\.(png|jpe?g|gif|webp|avif|svg|heic|bmp|tiff?)$/.test(name)) return "images";
  if (/\.(mp4|mov|mkv|avi|webm|m4v)$/.test(name)) return "videos";
  if (/\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|odt|ods|odp|json|xml)$/.test(name))
    return "documents";
  return "other";
}
export const listFiles = async (
  folderId: string | null,
  cursor: string | undefined,
  sort: Sort = "name",
  order: "asc" | "desc" = "asc",
  signal?: AbortSignal,
) =>
  expectData(
    await api.GET("/resources", {
      params: { query: { parentId: folderId ?? undefined, cursor, limit: PAGE_SIZE, sort, order } },
      signal,
    }),
  );
export const categoryCounts = async (signal?: AbortSignal) =>
  expectData(await api.GET("/resources/categories", { signal })).counts;
export const listCategoryFiles = async (
  category: Category,
  cursor: string | undefined,
  sort: Sort = "name",
  order: "asc" | "desc" = "asc",
  signal?: AbortSignal,
) =>
  expectData(
    await api.GET("/resources/categories/{category}", {
      params: { path: { category }, query: { cursor, limit: PAGE_SIZE, sort, order } },
      signal,
    }),
  );
export const getFile = async (id: string, signal?: AbortSignal) =>
  expectData(await api.GET("/resources/{id}", { params: { path: { id } }, signal })).resource;
function origin() {
  return window.location.origin;
}
export async function createFolder(parentId: string, name: string) {
  expectOk(
    await api.POST("/resources", {
      params: { header: { Origin: origin() } },
      body: { parentId, name },
    }),
  );
}
export async function renameFile(resource: Resource, name: string) {
  expectOk(
    await api.PATCH("/resources/{id}", {
      params: {
        path: { id: resource.id },
        header: { Origin: origin(), "If-Match": resource.etag },
      },
      body: { name, overwrite: false },
    }),
  );
}
export async function moveOrCopyFile(
  resource: Resource,
  parentId: string,
  name: string,
  copy: boolean,
) {
  const body = { parentId, name, overwrite: false };
  if (copy)
    expectOk(
      await api.POST("/resources/{id}/copy", {
        params: { path: { id: resource.id }, header: { Origin: origin() } },
        body,
      }),
    );
  else
    expectOk(
      await api.PATCH("/resources/{id}", {
        params: {
          path: { id: resource.id },
          header: { Origin: origin(), "If-Match": resource.etag },
        },
        body,
      }),
    );
}
export async function deleteFile(resource: Resource) {
  expectOk(
    await api.DELETE("/resources/{id}", {
      params: {
        path: { id: resource.id },
        header: { Origin: origin(), "If-Match": resource.etag },
      },
    }),
  );
}
// OpenAPI represents binary payloads as strings. Pass the actual File to fetch to
// preserve raw bytes, including zero-length files; never encode JSON or multipart.
export const contentUrl = (id: string) => `/api/v1/resources/${encodeURIComponent(id)}/content`;
export const uploadUrl = (parentId: string, name: string) =>
  `/api/v1/resources/upload?${new URLSearchParams({ parentId, name })}`;
function contentHeaders(file: File): Record<string, string> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error("Files must be at most 16 MiB.");
  return { "Content-Type": file.type || "application/octet-stream" };
}
export type FileRequest = (input: string, init: RequestInit) => Promise<Response>;
export async function uploadFile(parentId: string, file: File, request: FileRequest = fetch) {
  await expectRawOk(
    await request(uploadUrl(parentId, file.name), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: contentHeaders(file),
      body: file,
    }),
  );
}
export async function replaceFile(resource: Resource, file: File, request: FileRequest = fetch) {
  await expectRawOk(
    await request(contentUrl(resource.id), {
      method: "PUT",
      credentials: "same-origin",
      cache: "no-store",
      headers: { ...contentHeaders(file), "If-Match": resource.etag },
      body: file,
    }),
  );
}
export function downloadFile(resource: Resource) {
  const anchor = document.createElement("a");
  anchor.href = contentUrl(resource.id);
  anchor.download = resource.name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
