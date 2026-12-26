import { ApiError, api, errorMessage, expectData, expectOk, expectRawOk } from "@/lib/api/client";
import type { Category, Resource, Sort } from "@/lib/api/types";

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
export const previewContentUrl = (id: string, etag?: string) =>
  `${contentUrl(id)}?preview=1${etag ? `&etag=${encodeURIComponent(etag)}` : ""}`;
export const uploadUrl = (parentId: string, name: string) =>
  `/api/v1/resources/upload?${new URLSearchParams({ parentId, name })}`;
function contentHeaders(file: File): Record<string, string> {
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
export type UploadBatchResult = {
  uploaded: number;
  failed: { file: File; message: string }[];
};
export async function uploadFiles(
  parentId: string,
  files: File[],
  options: {
    request?: FileRequest;
    onFileError?: (file: File, message: string) => void;
  } = {},
): Promise<UploadBatchResult> {
  let uploaded = 0;
  const failed: { file: File; message: string }[] = [];
  for (const file of files) {
    try {
      await uploadFile(parentId, file, options.request ?? fetch);
      uploaded++;
    } catch (error) {
      const message = uploadErrorMessage(error, file.name, "create");
      failed.push({ file, message });
      options.onFileError?.(file, message);
      if (error instanceof ApiError && error.status === 401) break;
    }
  }
  return { uploaded, failed };
}
export type UploadOperation = "create" | "replace";
export function uploadErrorMessage(
  error: unknown,
  fileName?: string,
  operation: UploadOperation = "replace",
): string {
  const prefix = fileName ? `${fileName}: ` : "";
  if (!(error instanceof ApiError)) {
    return (
      prefix +
      "Upload interrupted or the service is unreachable. Refresh to confirm whether the file was saved, then try again."
    );
  }
  const detail = error.detail ?? "";
  switch (error.status) {
    case 413:
      if (error.code === "upload_limit_buffered" || /64\s*MiB|buffered/i.test(detail)) {
        return (
          prefix +
          "This upload method supports at most 64 MiB. Use the web app or a client that sends Content-Length, then try again."
        );
      }
      return (
        prefix +
        "The request exceeds the maximum size allowed by the service. Try a smaller file or split the upload."
      );
    case 507:
      return (
        prefix +
        "Not enough storage space. Free up space or ask an administrator to increase the quota, then try again."
      );
    case 400:
      if (error.code === "invalid_content_length" || /invalid content-length/i.test(detail)) {
        return prefix + "The upload length was invalid. Refresh and try again.";
      }
      if (error.code === "content_length_mismatch" || /length mismatch/i.test(detail)) {
        return (
          prefix +
          "The uploaded data did not match the declared Content-Length. Refresh to confirm, then retry the upload."
        );
      }
      return prefix + "The upload request was invalid. Refresh and try again.";
    case 409:
      return (
        prefix +
        "A conflicting change occurred. Refresh to confirm the current file, then try again."
      );
    case 412:
      return operation === "create"
        ? prefix + "A file with this name already exists. Rename it or use Replace file."
        : prefix +
            "The file version changed. Refresh to confirm the latest version before replacing it again.";
    case 423:
      return (
        prefix +
        "The file is locked. Wait for the lock to be released or unlock it in the client, then try again."
      );
    case 428:
      return prefix + "A current file version is required. Refresh before trying again.";
    case 401:
      return prefix + "Your session expired. Sign in again, then retry the upload.";
    case 403:
      return prefix + "You do not have permission to upload here. Check access and try again.";
    case 503:
      if (error.code === "upload_buffer_busy") {
        return (
          prefix +
          "The server is busy handling other uploads. Wait a moment and try again; refresh to confirm whether the file was saved if unsure."
        );
      }
      return (
        prefix +
        "The upload result is uncertain because the service is unavailable. Refresh to confirm whether the file was saved before retrying."
      );
    default:
      return prefix + "The upload failed. Refresh to confirm the current file, then try again.";
  }
}
export function mutationErrorMessage(
  error: unknown,
  formatError?: (error: unknown) => string,
): string {
  const detail = formatError ? formatError(error) : errorMessage(error);
  return error instanceof ApiError && (error.status === 412 || error.status === 428)
    ? detail + " Close this dialog and reopen the item to use its refreshed version."
    : detail;
}
export function downloadFile(resource: Resource) {
  const anchor = document.createElement("a");
  anchor.href = contentUrl(resource.id);
  anchor.download = resource.name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
