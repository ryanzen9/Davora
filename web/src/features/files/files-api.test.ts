import { describe, expect, test } from "bun:test";
import type { Resource } from "@/lib/api/types";
import { ApiError } from "@/lib/api/client";
import {
  type FileRequest,
  categoryOf,
  contentUrl,
  replaceFile,
  resourceQueryKey,
  uploadErrorMessage,
  uploadFile,
  uploadFiles,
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
  test("upload messages include filename, safe reason and next step for each failure", async () => {
    const attempt = async (response: Response, name = "photo.bin", replace = false) => {
      const file = new File(["new"], name, { type: "application/octet-stream" });
      const request: FileRequest = async () => response;
      try {
        if (replace) await replaceFile(fileResource, file, request);
        else await uploadFile("folder-1", file, request);
      } catch (error) {
        return uploadErrorMessage(error, name);
      }
      throw new Error("expected upload to fail");
    };
    const appTooBig = await attempt(
      Response.json(
        {
          error: "Upload exceeds the 64 MiB buffered limit; use the web app or send Content-Length",
          code: "upload_limit_buffered",
        },
        { status: 413 },
      ),
    );
    expect(appTooBig).toContain("photo.bin:");
    expect(appTooBig).toContain("64 MiB");
    expect(appTooBig).toContain("Content-Length");
    expect(appTooBig).toContain("try again");

    const appTooBigByText = await attempt(
      Response.json(
        {
          error: "Upload exceeds the 64 MiB buffered limit; use the web app or send Content-Length",
        },
        { status: 413 },
      ),
      "replace.bin",
      true,
    );
    expect(appTooBigByText).toContain("replace.bin:");
    expect(appTooBigByText).toContain("64 MiB");

    for (const platform413 of [
      new Response("<!doctype html><html><body>413 Request Entity Too Large</body></html>", {
        status: 413,
        headers: { "Content-Type": "text/html" },
      }),
      new Response(null, { status: 413 }),
      Response.json({ error: "Request entity too large" }, { status: 413 }),
    ]) {
      const message = await attempt(platform413, "platform.bin");
      expect(message).toContain("platform.bin:");
      expect(message).toContain("maximum size allowed by the service");
      expect(message).toContain("Try a smaller file");
      expect(message).not.toContain("64 MiB");
      expect(message).not.toContain("<html>");
    }

    const quota = await attempt(
      Response.json({ error: "Storage quota exceeded" }, { status: 507 }),
    );
    expect(quota).toContain("storage space");
    expect(quota).toContain("Free up space");
    expect(quota).toContain("administrator");

    const badLength = await attempt(
      Response.json(
        { error: "Invalid Content-Length", code: "invalid_content_length" },
        { status: 400 },
      ),
    );
    const mismatch = await attempt(
      Response.json(
        { error: "Content length mismatch", code: "content_length_mismatch" },
        { status: 400 },
      ),
    );
    const other400 = await attempt(
      Response.json({ error: "Partial PUT unsupported" }, { status: 400 }),
    );
    expect(new Set([badLength, mismatch, other400]).size).toBe(3);
    expect(badLength).toContain("upload length was invalid");
    expect(mismatch).toContain("did not match the declared Content-Length");
    expect(other400).toContain("upload request was invalid");
    expect(other400).not.toContain("Partial PUT");

    expect(await attempt(Response.json({ error: "Conflict" }, { status: 409 }))).toContain(
      "Refresh to confirm",
    );
    expect(await attempt(Response.json({ error: "Stale" }, { status: 412 }))).toContain(
      "version changed",
    );
    expect(await attempt(Response.json({ error: "Locked" }, { status: 423 }))).toContain("locked");
    expect(await attempt(Response.json({ error: "Unavailable" }, { status: 503 }))).toContain(
      "Refresh to confirm",
    );
    const network = await attempt(
      Promise.reject(new TypeError("Failed to fetch")) as unknown as Response,
    );
    expect(network).toContain("Refresh to confirm");
    expect(network).not.toContain("Failed to fetch");
  });
  test("batch upload keeps per-file feedback and counts successes", async () => {
    const files = [
      new File(["a"], "ok.txt", { type: "text/plain" }),
      new File(["b"], "blocked.txt", { type: "text/plain" }),
      new File(["c"], "last.txt", { type: "text/plain" }),
    ];
    const errors: string[] = [];
    let requests = 0;
    const request: FileRequest = async (url) => {
      requests++;
      const name = new URL(String(url), "https://example.test").searchParams.get("name");
      if (name === "blocked.txt")
        return Response.json({ error: "Storage quota exceeded" }, { status: 507 });
      return new Response(null, { status: 201 });
    };
    const result = await uploadFiles("folder-1", files, {
      request,
      onFileError: (file, message) => errors.push(file.name + "=" + message),
    });
    expect(requests).toBe(3);
    expect(result.uploaded).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("blocked.txt=");
    expect(errors[0]).toContain("storage space");
  });
  test("batch upload stops after an expired session", async () => {
    const files = ["one.txt", "two.txt"].map((name) => new File(["x"], name));
    const errors: string[] = [];
    let requests = 0;
    const request: FileRequest = async () => {
      requests++;
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    };
    const result = await uploadFiles("folder-1", files, {
      request,
      onFileError: (_file, message) => errors.push(message),
    });
    expect(requests).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(errors[0]).toContain("session expired");
  });
});
