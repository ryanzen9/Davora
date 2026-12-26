import { describe, expect, test } from "bun:test";
import type { Resource } from "@/lib/api/types";
import { ApiError } from "@/lib/api/client";
import {
  type FileRequest,
  type UploadFileProgress,
  type UploadProgress,
  categoryOf,
  contentUrl,
  mutationErrorMessage,
  replaceFile,
  resourceQueryKey,
  uploadErrorMessage,
  uploadFile,
  uploadFiles,
  uploadUrl,
  xhrFileRequest,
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
        return uploadErrorMessage(error, name, replace ? "replace" : "create");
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
    const createConflict = await attempt(
      Response.json({ error: "Request precondition failed" }, { status: 412 }),
      "duplicate.bin",
      false,
    );
    expect(createConflict).toContain("duplicate.bin:");
    expect(createConflict).toContain("already exists");
    expect(createConflict).toContain("Rename it or use Replace file");
    expect(createConflict).not.toContain("version changed");
    expect(
      await attempt(
        Response.json({ error: "Request precondition failed" }, { status: 412 }),
        "replace.bin",
        true,
      ),
    ).toContain("version changed");
    expect(await attempt(Response.json({ error: "Locked" }, { status: 423 }))).toContain("locked");
    expect(await attempt(Response.json({ error: "Unavailable" }, { status: 503 }))).toContain(
      "Refresh to confirm",
    );
    const busy = await attempt(
      Response.json(
        { error: "Upload buffer is busy; retry shortly", code: "upload_buffer_busy" },
        { status: 503 },
      ),
      "busy.bin",
    );
    expect(busy).toContain("server is busy handling other uploads");
    expect(busy).toContain("try again");
    expect(busy).not.toContain("quota");
    expect(busy).not.toContain("smaller");
    const network = await attempt(
      Promise.reject(new TypeError("Failed to fetch")) as unknown as Response,
    );
    expect(network).toContain("Refresh to confirm");
    expect(network).not.toContain("Failed to fetch");
  });
  test("replace conflicts keep ApiError guidance and reopening submits the refreshed ETag", async () => {
    const file = new File(["new"], "replace.bin");
    const stale = { ...fileResource, etag: '"old-version"' };
    const seen: (string | null)[] = [];
    let calls = 0;
    const request: FileRequest = async (_url, init) => {
      const ifMatch = new Headers(init?.headers).get("If-Match");
      seen.push(ifMatch);
      calls++;
      if (calls === 1)
        return Response.json({ error: "Request precondition failed" }, { status: 412 });
      return new Response(null, { status: 204 });
    };
    let caught: unknown;
    try {
      await replaceFile(stale, file, request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(412);
    expect((caught as ApiError).code).toBeNull();
    const message = mutationErrorMessage(caught, (error) =>
      uploadErrorMessage(error, "replace.bin", "replace"),
    );
    expect(message).toContain("replace.bin:");
    expect(message).toContain("version changed");
    expect(message).toContain(
      "Close this dialog and reopen the item to use its refreshed version.",
    );
    expect(calls).toBe(1);
    expect(seen).toEqual(['"old-version"']);

    // Closing and reopening from the refreshed list supplies the new If-Match.
    await replaceFile({ ...fileResource, etag: '"new-version"' }, file, request);
    expect(calls).toBe(2);
    expect(seen).toEqual(['"old-version"', '"new-version"']);

    let missingPrecondition: unknown;
    const missingRequest: FileRequest = async () =>
      Response.json({ error: "If-Match required" }, { status: 428 });
    try {
      await replaceFile(stale, file, missingRequest);
    } catch (error) {
      missingPrecondition = error;
    }
    expect(missingPrecondition).toBeInstanceOf(ApiError);
    expect(
      mutationErrorMessage(missingPrecondition, (error) =>
        uploadErrorMessage(error, "replace.bin", "replace"),
      ),
    ).toContain("Close this dialog and reopen the item to use its refreshed version.");
  });
  test("batch upload reports duplicate names as create conflicts", async () => {
    const errors: string[] = [];
    const request: FileRequest = async () =>
      Response.json({ error: "Request precondition failed" }, { status: 412 });
    const result = await uploadFiles("folder-1", [new File(["x"], "duplicate.bin")], {
      request,
      onFileError: (_file, message) => errors.push(message),
    });
    expect(result.uploaded).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(errors[0]).toContain("duplicate.bin:");
    expect(errors[0]).toContain("already exists");
    expect(errors[0]).not.toContain("version changed");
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
  test("upload reports normalized progress from the transport", async () => {
    const file = new File(["0123456789"], "progress.txt");
    const seen: UploadProgress[] = [];
    const request: FileRequest = async (_url, _init, onProgress) => {
      onProgress?.({ loaded: 4, total: 10 });
      onProgress?.({ loaded: 25, total: 10 });
      return new Response(null, { status: 201 });
    };
    await uploadFile("folder-1", file, request, (progress) => seen.push(progress));
    expect(seen).toEqual([
      { loaded: 4, total: 10 },
      { loaded: 10, total: 10 },
    ]);
  });
  test("batch upload reports each file lifecycle with intermediate progress", async () => {
    const files = [
      new File(["abc"], "ok.txt", { type: "text/plain" }),
      new File(["xy"], "blocked.txt", { type: "text/plain" }),
      new File(["z"], "last.txt", { type: "text/plain" }),
    ];
    const events: UploadFileProgress[] = [];
    const request: FileRequest = async (url, _init, onProgress) => {
      const name = new URL(String(url), "https://example.test").searchParams.get("name");
      onProgress?.({ loaded: 1, total: 3 });
      if (name === "blocked.txt")
        return Response.json({ error: "Storage quota exceeded" }, { status: 507 });
      onProgress?.({ loaded: 3, total: 3 });
      return new Response(null, { status: 201 });
    };
    const result = await uploadFiles("folder-1", files, {
      request,
      onFileProgress: (event) => events.push(event),
    });
    expect(result.uploaded).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(
      events
        .filter((event) => event.file === files[0])
        .map((event) => [event.phase, event.loaded, event.total]),
    ).toEqual([
      ["uploading", 0, 3],
      ["uploading", 1, 3],
      ["uploading", 3, 3],
      ["complete", 3, 3],
    ]);
    const blocked = events.filter((event) => event.file === files[1]);
    expect(blocked.map((event) => [event.phase, event.loaded, event.total])).toEqual([
      ["uploading", 0, 2],
      ["uploading", 1, 2],
      ["error", 1, 2],
    ]);
    expect(blocked.at(-1)?.message).toContain("blocked.txt:");
    expect(blocked.at(-1)?.message).toContain("storage space");
    expect(events.filter((event) => event.file === files[2]).at(-1)?.phase).toBe("complete");
  });
  test("xhr transport sends raw bytes, reports progress and maps responses", async () => {
    class FakeTarget {
      listeners = new Map<
        string,
        ((event: { lengthComputable: boolean; loaded: number; total: number }) => void)[]
      >();
      addEventListener(
        type: string,
        listener: (event: { lengthComputable: boolean; loaded: number; total: number }) => void,
      ) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      emit(type: string, event = { lengthComputable: false, loaded: 0, total: 0 }) {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
    }
    class FakeXMLHttpRequest {
      static instances: FakeXMLHttpRequest[] = [];
      method = "";
      url = "";
      async = false;
      withCredentials = false;
      headers = new Map<string, string>();
      upload = new FakeTarget();
      listeners = new Map<string, (() => void)[]>();
      responseText = "";
      status = 0;
      statusText = "";
      sent: unknown;
      constructor() {
        FakeXMLHttpRequest.instances.push(this);
      }
      open(method: string, url: string, async: boolean) {
        this.method = method;
        this.url = url;
        this.async = async;
      }
      setRequestHeader(key: string, value: string) {
        this.headers.set(key.toLowerCase(), value);
      }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      emit(type: string) {
        for (const listener of this.listeners.get(type) ?? []) listener();
      }
      getAllResponseHeaders() {
        return "content-type: application/json\r\nx-test: 1\r\n";
      }
      send(body: unknown) {
        this.sent = body;
      }
    }
    const original = globalThis.XMLHttpRequest;
    (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXMLHttpRequest;
    try {
      const file = new File(["hello"], "hello.txt", { type: "text/plain" });
      const progress: UploadProgress[] = [];
      const pending = uploadFile("folder-1", file, xhrFileRequest, (event) => progress.push(event));
      const xhr = FakeXMLHttpRequest.instances.at(-1)!;
      expect(xhr.method).toBe("POST");
      expect(xhr.url).toBe(uploadUrl("folder-1", "hello.txt"));
      expect(xhr.async).toBe(true);
      expect(xhr.headers.get("content-type")).toBe(file.type);
      expect(xhr.sent).toBe(file);
      xhr.upload.emit("progress", { lengthComputable: true, loaded: 2, total: 5 });
      xhr.upload.emit("progress", { lengthComputable: true, loaded: 3, total: 5 });
      xhr.upload.emit("progress", { lengthComputable: true, loaded: 9, total: 5 });
      xhr.status = 201;
      xhr.statusText = "Created";
      xhr.emit("load");
      await pending;
      expect(progress).toEqual([
        { loaded: 2, total: 5 },
        { loaded: 5, total: 5 },
      ]);

      const stale = replaceFile(fileResource, file, xhrFileRequest);
      const put = FakeXMLHttpRequest.instances.at(-1)!;
      expect(put.method).toBe("PUT");
      expect(put.url).toBe(contentUrl(fileResource.id));
      expect(put.headers.get("if-match")).toBe(fileResource.etag);
      put.status = 412;
      put.responseText = JSON.stringify({ error: "Request precondition failed" });
      put.emit("load");
      await expect(stale).rejects.toBeInstanceOf(ApiError);

      const offline = uploadFile("folder-1", file, xhrFileRequest);
      FakeXMLHttpRequest.instances.at(-1)!.emit("error");
      await expect(offline).rejects.toBeInstanceOf(TypeError);
    } finally {
      (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = original;
    }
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
