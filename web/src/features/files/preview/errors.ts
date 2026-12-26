import { ApiError } from "@/lib/api/client";
import type { PreviewFailureInfo, PreviewFailureKind } from "./types";

export class PreviewFailure extends Error {
  readonly kind: PreviewFailureKind;
  readonly status: number | null;
  readonly code: string | null;
  constructor(kind: PreviewFailureKind, options: { status?: number; code?: string } = {}) {
    super(kind);
    this.name = "PreviewFailure";
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
  }
}

const ACCESS_KINDS = new Set<PreviewFailureKind>(["expired", "forbidden", "notfound"]);

export function failureDetails(kind: PreviewFailureKind): PreviewFailureInfo {
  const restricted = ACCESS_KINDS.has(kind);
  switch (kind) {
    case "unsupported":
      return {
        kind,
        title: "Preview unavailable",
        message:
          "This file type or content is not supported for preview. Download it to open it locally.",
        canRetry: false,
        canReload: false,
        canDownload: true,
        restricted,
      };
    case "encoding":
      return {
        kind,
        title: "Unsupported text encoding",
        message: "This text file is not valid UTF-8. Download it to open it with another app.",
        canRetry: false,
        canReload: false,
        canDownload: true,
        restricted,
      };
    case "corrupt":
      return {
        kind,
        title: "Unable to preview file",
        message:
          "This file appears to be damaged or cannot be decoded. Download it to try opening it locally.",
        canRetry: false,
        canReload: false,
        canDownload: true,
        restricted,
      };
    case "limit":
      return {
        kind,
        title: "File too large to preview",
        message: "This file exceeds the preview limit. Download it to view it locally.",
        canRetry: false,
        canReload: false,
        canDownload: true,
        restricted,
      };
    case "updated":
      return {
        kind,
        title: "File updated",
        message:
          "This file changed since the list was loaded. Reload the preview to use the latest version.",
        canRetry: false,
        canReload: true,
        canDownload: true,
        restricted,
      };
    case "network":
      return {
        kind,
        title: "Unable to load preview",
        message: "The preview could not be loaded. Check your connection and try again.",
        canRetry: true,
        canReload: false,
        canDownload: true,
        restricted,
      };
    case "forbidden":
      return {
        kind,
        title: "Access unavailable",
        message:
          "You do not have permission to view this file anymore. Return to the file list or refresh access.",
        canRetry: false,
        canReload: false,
        canDownload: false,
        restricted,
      };
    case "notfound":
      return {
        kind,
        title: "File unavailable",
        message: "This file no longer exists. Return to the file list and refresh it.",
        canRetry: false,
        canReload: false,
        canDownload: false,
        restricted,
      };
    case "expired":
      return {
        kind,
        title: "Session expired",
        message: "Your session has expired. Sign in again to keep previewing files.",
        canRetry: false,
        canReload: false,
        canDownload: false,
        restricted,
      };
    case "empty":
      return {
        kind,
        title: "File is empty",
        message: "This file has no content to preview. Download it if you need an empty copy.",
        canRetry: false,
        canReload: false,
        canDownload: true,
        restricted,
      };
    default:
      return {
        kind,
        title: "Unable to load preview",
        message: "The preview could not be loaded. Try again or download the file.",
        canRetry: true,
        canReload: false,
        canDownload: true,
        restricted,
      };
  }
}

export function failureFromUnknown(error: unknown): PreviewFailureInfo {
  if (error instanceof PreviewFailure) return failureDetails(error.kind);
  if (error instanceof ApiError) {
    if (error.status === 401) return failureDetails("expired");
    if (error.status === 403) return failureDetails("forbidden");
    if (error.status === 404) return failureDetails("notfound");
    if (error.status === 412) return failureDetails("updated");
    if (error.status === 413) return failureDetails("limit");
    if (error.status === 415) return failureDetails("unsupported");
    if (error.status >= 500) return failureDetails("network");
  }
  if (error instanceof TypeError) return failureDetails("network");
  return failureDetails("unknown");
}

export function failureFromStatus(status: number, code?: string | null): PreviewFailure {
  if (status === 401) return new PreviewFailure("expired", { status });
  if (status === 403) return new PreviewFailure("forbidden", { status });
  if (status === 404) return new PreviewFailure("notfound", { status });
  if (status === 412) return new PreviewFailure("updated", { status });
  if (status === 413) return new PreviewFailure("limit", { status, code: code ?? undefined });
  if (status === 415) return new PreviewFailure("unsupported", { status, code: code ?? undefined });
  if (status === 416) return new PreviewFailure("corrupt", { status });
  if (status >= 500) return new PreviewFailure("network", { status });
  return new PreviewFailure("unknown", { status, code: code ?? undefined });
}
