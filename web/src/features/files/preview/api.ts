import type { Resource } from "@/lib/api/types";
import { contentUrl, previewContentUrl } from "../files-api";
import { PreviewFailure, failureFromStatus } from "./errors";
import { MARKDOWN_MAX_BYTES, TEXT_MAX_BYTES } from "./limits";
import { decodeUtf8Preview, readLimitedResponse } from "./read";

function notifySessionExpired() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("davora:session-expired"));
}

export async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const body = await response.clone().json();
    if (body && typeof body === "object" && "code" in body && typeof body.code === "string")
      return body.code;
  } catch {
    /* Non-JSON proxy/platform responses are mapped by status only. */
  }
  return null;
}

export type PreviewFetchOptions = {
  preview?: boolean;
  range?: string;
  signal?: AbortSignal;
  ifMatch?: boolean;
};

export async function fetchPreviewResource(
  resource: Resource,
  options: PreviewFetchOptions = {},
): Promise<Response> {
  const { preview = true, range, signal, ifMatch = true } = options;
  const headers = new Headers();
  if (range) headers.set("Range", range);
  if (ifMatch && resource.etag) headers.set("If-Match", resource.etag);
  let response: Response;
  try {
    response = await fetch(preview ? previewContentUrl(resource.id) : contentUrl(resource.id), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers,
      signal,
    });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError"))
      throw error;
    throw new PreviewFailure("network");
  }
  if (!response.ok) {
    const code = await readErrorCode(response);
    if (response.status === 401) notifySessionExpired();
    throw failureFromStatus(response.status, code);
  }
  const responseEtag = response.headers.get("ETag");
  if (ifMatch && resource.etag && responseEtag && responseEtag !== resource.etag) {
    // Defensive check in case a proxy strips If-Match or serves a cached version.
    await response.body?.cancel().catch(() => undefined);
    throw new PreviewFailure("updated");
  }
  return response;
}

export async function probePreviewResource(
  resource: Resource,
  kind: "video" | "audio" | "pdf",
  signal?: AbortSignal,
) {
  if (resource.size === 0) throw new PreviewFailure("empty");
  const response = await fetchPreviewResource(resource, {
    preview: true,
    range: "bytes=0-0",
    signal,
  });
  const contentType = (response.headers.get("Content-Type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  await response.body?.cancel().catch(() => undefined);
  if (kind === "pdf") {
    if (contentType !== "application/pdf") throw new PreviewFailure("unsupported");
  } else if (!contentType.startsWith(kind + "/")) {
    throw new PreviewFailure("unsupported");
  }
}

export async function fetchPreviewArrayBuffer(
  resource: Resource,
  options: {
    limitBytes: number;
    range?: string;
    preview?: boolean;
    onProgress?: (loaded: number, total: number) => void;
    signal?: AbortSignal;
  },
): Promise<BoundedArrayBuffer> {
  if ((options.limitBytes === 0 && resource.size > 0) || resource.size > options.limitBytes)
    throw new PreviewFailure("limit");
  const response = await fetchPreviewResource(resource, {
    preview: options.preview,
    range: options.range,
    signal: options.signal,
  });
  const result = await readLimitedResponse(response, {
    limitBytes: options.limitBytes,
    expectedSize: resource.size,
    onProgress: options.onProgress,
    signal: options.signal,
  });
  if (result.bytes.length > options.limitBytes) throw new PreviewFailure("limit");
  return result;
}
export type BoundedArrayBuffer = {
  bytes: Uint8Array;
  truncated: boolean;
  totalBytes: number;
};

export function feedPreview(
  resource: Resource,
  options: { limitBytes: number; range?: string; signal?: AbortSignal },
) {
  return fetchPreviewArrayBuffer(resource, { ...options, preview: true });
}

export async function readTextPreview(
  resource: Resource,
  options: {
    kind: "text" | "markdown";
    onProgress?: (loaded: number, total: number) => void;
    signal?: AbortSignal;
  },
): Promise<{ text: string; truncated: boolean; totalBytes: number }> {
  const limit = options.kind === "markdown" ? MARKDOWN_MAX_BYTES : TEXT_MAX_BYTES;
  const range = resource.size > 0 ? `bytes=0-${Math.max(0, limit - 1)}` : undefined;
  // Text and Markdown are decoded as data, never rendered as HTML. Use the
  // regular content endpoint with Range and a strict streaming byte cap.
  const response = await fetchPreviewResource(resource, {
    preview: false,
    range,
    signal: options.signal,
  });
  const bounded = await readLimitedResponse(response, {
    limitBytes: limit,
    expectedSize: resource.size,
    onProgress: options.onProgress,
    signal: options.signal,
  });
  return {
    text: decodeUtf8Preview(bounded.bytes, bounded.truncated),
    truncated: bounded.truncated || resource.size > limit,
    totalBytes: bounded.totalBytes,
  };
}
