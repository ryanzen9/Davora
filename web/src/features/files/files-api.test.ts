import { describe, expect, test } from "bun:test";
import type { Resource } from "@/lib/api/types";
import { ApiError } from "@/lib/api/client";
import {
  type FileRequest,
  categoryOf,
  contentUrl,
  MAX_UPLOAD_BYTES,
  replaceFile,
  resourceQueryKey,
  uploadFile,
  uploadUrl,
} from "./files-api";

const fileResource: Resource = {
  id: "file/opaque#id",
  parentId: "folder-1",
  name: "example.pdf",
  kind: "file",
  path: "/example.pdf",
  size: 2,
  contentType: "application/pdf",
  createdAt: "2026-01-01T00:00:00Z",
  modifiedAt: "2026-01-01T00:00:00Z",
  etag: '"current-version"',
  permission: "write",
};
describe("live files adapter", () => {
  test("category icons distinguish directories and common file types", () => {
    expect(categoryOf({ ...fileResource, kind: "directory" })).toBeNull();
    expect(categoryOf(fileResource)).toBe("documents");
    expect(categoryOf({ ...fileResource, name: "wrong.png", contentType: "video/mp4" })).toBe(
      "videos",
    );
    expect(
      categoryOf({ ...fileResource, name: "photo.JPG", contentType: "application/octet-stream" }),
    ).toBe("images");
    expect(categoryOf({ ...fileResource, name: "report", contentType: "application/pdf" })).toBe(
      "documents",
    );
    expect(categoryOf({ ...fileResource, name: "photograph", contentType: "image/jpeg" })).toBe(
      "images",
    );
    expect(categoryOf({ ...fileResource, name: "video.mov", contentType: null })).toBe("videos");
    expect(
      categoryOf({ ...fileResource, name: "archive.zip", contentType: "application/zip" }),
    ).toBe("other");
  });
  test("query keys are session scoped and URLs encode opaque IDs and filenames", () => {
    expect(resourceQueryKey("user-a")).toEqual(["session", "user-a", "resources"]);
    expect(resourceQueryKey("user-b")).not.toEqual(resourceQueryKey("user-a"));
    expect(contentUrl(fileResource.id)).toBe("/api/v1/resources/file%2Fopaque%23id/content");
    const url = new URL(uploadUrl("folder+1", "a & b.txt"), "https://example.test");
    expect(url.searchParams.get("parentId")).toBe("folder+1");
    expect(url.searchParams.get("name")).toBe("a & b.txt");
  });
  test("upload sends actual raw bytes and does not send a replacement precondition", async () => {
    const bytes = new File([new Uint8Array([0, 255, 1])], "raw.bin", {
      type: "application/octet-stream",
    });
    let called = false;
    const request: FileRequest = async (url, init) => {
      called = true;
      expect(String(url)).toBe("/api/v1/resources/upload?parentId=folder-1&name=raw.bin");
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("same-origin");
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toBe("application/octet-stream");
      expect(headers.get("If-Match")).toBeNull();
      expect(init?.body).toBe(bytes);
      return new Response(null, { status: 201 });
    };
    await uploadFile("folder-1", bytes, request);
    expect(called).toBe(true);
  });
  test("replacement binds displayed ETag and reports stale versions", async () => {
    const bytes = new File(["new"], "raw.txt", { type: "text/plain" });
    const request: FileRequest = async (url, init) => {
      expect(String(url)).toBe(contentUrl(fileResource.id));
      expect(init?.method).toBe("PUT");
      expect(new Headers(init?.headers).get("If-Match")).toBe(fileResource.etag);
      expect(init?.body).toBe(bytes);
      return Response.json({ error: "precondition failed" }, { status: 412 });
    };
    await expect(replaceFile(fileResource, bytes, request)).rejects.toBeInstanceOf(ApiError);
  });
  test("oversized uploads are rejected before contacting the server", async () => {
    const request: FileRequest = async () => {
      throw new Error("must not call fetch");
    };
    await expect(
      uploadFile("folder-1", new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin"), request),
    ).rejects.toThrow("16 MiB");
  });
});
