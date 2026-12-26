import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Resource } from "@/lib/api/types";
import { ApiError } from "@/lib/api/client";
import { MarkdownBody, safeMarkdownUrl } from "./MarkdownBody";
import { PreviewFailureView } from "./common";
import {
  expectedImageMime,
  imageDimensionsFromBytes,
  imageSignatureMime,
  previewKind,
} from "./detect";
import { PreviewFailure, failureDetails, failureFromStatus, failureFromUnknown } from "./errors";
import { feedPreview, probePreviewResource, readTextPreview } from "./api";
import { readLimitedResponse, decodeUtf8Preview } from "./read";
import {
  escapeAction,
  movePreviewIndex,
  previewFileItems,
  shouldIgnoreListSpaceShortcut,
  shouldIgnorePreviewShortcut,
} from "./shortcuts";
import { previewContentUrl } from "../files-api";
import { createMockState } from "@/lib/api/mock";
import type { PreviewFailureKind } from "./types";

const file: Resource = {
  id: "file/opaque#id",
  parentId: "folder-1",
  name: "example.png",
  kind: "file",
  path: "/example.png",
  size: 12,
  contentType: "image/png",
  createdAt: "2026-01-01T00:00:00Z",
  modifiedAt: "2026-01-01T00:00:00Z",
  etag: '"version-1"',
  permission: "read",
};
const encoder = new TextEncoder();

describe("preview type detection and byte verification", () => {
  test("maps supported extensions only when declared MIME agrees", () => {
    expect(previewKind(file)).toBe("image");
    expect(previewKind({ ...file, name: "photo.JPG", contentType: "image/jpeg" })).toBe("image");
    expect(previewKind({ ...file, name: "guide.pdf", contentType: "application/pdf" })).toBe("pdf");
    expect(previewKind({ ...file, name: "clip.mp4", contentType: "video/mp4" })).toBe("video");
    expect(previewKind({ ...file, name: "clip.webm", contentType: "video/webm" })).toBe("video");
    expect(previewKind({ ...file, name: "clip.mov", contentType: "video/quicktime" })).toBe(
      "video",
    );
    expect(previewKind({ ...file, name: "track.mp3", contentType: "audio/mpeg" })).toBe("audio");
    expect(previewKind({ ...file, name: "track.wav", contentType: "audio/wav" })).toBe("audio");
    expect(previewKind({ ...file, name: "track.m4a", contentType: "audio/mp4" })).toBe("audio");
    expect(previewKind({ ...file, name: "track.ogg", contentType: "audio/ogg" })).toBe("audio");
    expect(previewKind({ ...file, name: "track.flac", contentType: "audio/flac" })).toBe("audio");
    expect(previewKind({ ...file, name: "notes.txt", contentType: "text/plain" })).toBe("text");
    expect(previewKind({ ...file, name: "app.log", contentType: null })).toBe("text");
    expect(
      previewKind({ ...file, name: "settings.ini", contentType: "application/octet-stream" }),
    ).toBe("text");
    expect(previewKind({ ...file, name: "server.conf", contentType: "text/plain" })).toBe("text");
    expect(
      previewKind({ ...file, name: "README.md", contentType: "text/markdown; charset=utf-8" }),
    ).toBe("markdown");
    expect(previewKind({ ...file, name: "long.markdown", contentType: "text/x-markdown" })).toBe(
      "markdown",
    );
  });
  test("conflicting, active and unsupported formats safely degrade", () => {
    expect(previewKind(file)).not.toBe("unsupported");
    expect(previewKind({ ...file, contentType: "text/html" })).toBe("unsupported");
    expect(previewKind({ ...file, name: "image.svg", contentType: "image/svg+xml" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "page.html", contentType: "text/html" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "script.js", contentType: "text/javascript" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "photo.png", contentType: "video/mp4" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "notes.txt", contentType: "text/html" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "archive.zip", contentType: "application/zip" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, name: "no-extension", contentType: "image/png" })).toBe(
      "unsupported",
    );
    expect(previewKind({ ...file, kind: "directory", contentType: null })).toBe("unsupported");
  });
  test("image signatures reject active content and mismatched formats", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(imageSignatureMime(png)).toBe("image/png");
    expect(imageSignatureMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageSignatureMime(encoder.encode("GIF89a"))).toBe("image/gif");
    expect(
      imageSignatureMime(
        new Uint8Array([...encoder.encode("RIFF"), 0, 0, 0, 0, ...encoder.encode("WEBP")]),
      ),
    ).toBe("image/webp");
    expect(imageSignatureMime(encoder.encode("BM"))).toBe("image/bmp");
    expect(
      imageSignatureMime(
        new Uint8Array([...encoder.encode("\0\0\0\u001cftypavif")].map((x) => x & 0xff)),
      ),
    ).toBe("image/avif");
    expect(imageSignatureMime(encoder.encode("<svg onload=alert(1)>"))).toBeNull();
    expect(imageSignatureMime(encoder.encode("<html>"))).toBeNull();
    expect(expectedImageMime("image", { name: "photo.jpg", contentType: "image/jpeg" })).toBe(
      "image/jpeg",
    );
    expect(expectedImageMime("image", { name: "photo.avif", contentType: null })).toBe(
      "image/avif",
    );
    const header = new Uint8Array(24);
    header.set(png);
    const view = new DataView(header.buffer);
    view.setUint32(16, 12000);
    view.setUint32(20, 8000);
    expect(imageDimensionsFromBytes(header)).toEqual({ width: 12000, height: 8000 });
    expect(imageDimensionsFromBytes(png)).toBeNull();
    const gif = new Uint8Array(10);
    gif.set(encoder.encode("GIF89a"));
    new DataView(gif.buffer).setUint16(6, 640, true);
    new DataView(gif.buffer).setUint16(8, 480, true);
    expect(imageDimensionsFromBytes(gif)).toEqual({ width: 640, height: 480 });
  });
});

describe("preview URL, fetch guards and response mapping", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  test("preview URL encodes opaque IDs and uses verified preview mode", () => {
    expect(previewContentUrl(file.id)).toBe(
      "/api/v1/resources/file%2Fopaque%23id/content?preview=1",
    );
    expect(previewContentUrl(file.id, '"version-1"')).toBe(
      "/api/v1/resources/file%2Fopaque%23id/content?preview=1&etag=%22version-1%22",
    );
  });
  test("preview requests send session credentials, no-store, Range and If-Match", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { ETag: '"version-1"', "Content-Range": "bytes 0-3/12" },
      });
    }) as unknown as typeof fetch;
    const result = await feedPreview(
      { ...file, size: 4 },
      {
        range: "bytes=0-3",
        limitBytes: 4,
      },
    );
    expect(seen[0]?.url).toBe(previewContentUrl(file.id));
    const init = seen[0]!.init!;
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
    const headers = new Headers(init.headers);
    expect(headers.get("Range")).toBe("bytes=0-3");
    expect(headers.get("If-Match")).toBe('"version-1"');
    expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4]);
  });
  test("maps preview error statuses to safe states without leaking backend text", async () => {
    const cases: [number, PreviewFailureKind, string, boolean, boolean][] = [
      [401, "expired", "Session expired", false, false],
      [403, "forbidden", "Access unavailable", false, false],
      [404, "notfound", "File unavailable", false, false],
      [412, "updated", "File updated", false, true],
      [413, "limit", "File too large to preview", false, true],
      [415, "unsupported", "Preview unavailable", false, true],
      [416, "corrupt", "Unable to preview file", false, true],
      [503, "network", "Unable to load preview", true, true],
    ];
    for (const [status, kind, title, canRetry, canDownload] of cases) {
      globalThis.fetch = (async () =>
        Response.json(
          { error: "private storage key leaked?" },
          { status },
        )) as unknown as typeof fetch;
      const error = await probePreviewResource(
        { ...file, name: "clip.mp4", size: 10 },
        "video",
      ).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(PreviewFailure);
      const details = failureFromUnknown(error);
      expect(details.kind).toBe(kind);
      expect(details.title).toBe(title);
      expect(details.canRetry).toBe(canRetry);
      expect(details.canDownload).toBe(canDownload);
      expect(details.message).not.toContain("private");
    }
    const fromApi = failureFromUnknown(new ApiError(412, "Moved", { detail: "secret" }));
    expect(fromApi.kind).toBe("updated");
    expect(failureFromUnknown(new TypeError("Failed to fetch")).kind).toBe("network");
    expect(failureFromStatus(500).kind).toBe("network");
  });
  test("version changes reject stale ETag responses even if a proxy ignores If-Match", async () => {
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { ETag: '"new-version"' },
      })) as unknown as typeof fetch;
    const error = await feedPreview({ ...file, size: 4 }, { limitBytes: 10 }).catch(
      (value: unknown) => value,
    );
    expect(error).toBeInstanceOf(PreviewFailure);
    expect(failureFromUnknown(error).kind).toBe("updated");
  });
});

describe("bounded streaming reads and UTF-8 safety", () => {
  test("stops reading after the limit when a server ignores Range and returns 200", async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { "Content-Length": String(20 * 64 * 1024) },
    });
    const result = await readLimitedResponse(response, { limitBytes: 1024 });
    expect(result.bytes.length).toBe(1024);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(5);
    expect(result.bytes.every((byte) => byte === 97)).toBe(true);
  });
  test("distinguishes exact-limit files from truncation and uses Content-Range totals", async () => {
    const exact = await readLimitedResponse(new Response(new Uint8Array(8).fill(1)), {
      limitBytes: 8,
      expectedSize: 8,
    });
    expect(exact.truncated).toBe(false);
    expect(exact.bytes.length).toBe(8);
    const longer = await readLimitedResponse(new Response(new Uint8Array(9).fill(1)), {
      limitBytes: 8,
      expectedSize: 9,
    });
    expect(longer.truncated).toBe(true);
    expect(longer.bytes.length).toBe(8);
    const ranged = await readLimitedResponse(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { "Content-Range": "bytes 0-2/100" },
      }),
      { limitBytes: 3, expectedSize: 100 },
    );
    expect(ranged.truncated).toBe(true);
    expect(ranged.totalBytes).toBe(100);
  });
  test("decodes Chinese UTF-8 and trims only an incomplete boundary sequence", async () => {
    const bytes = encoder.encode("你好，Davora");
    expect(decodeUtf8Preview(bytes, false)).toBe("你好，Davora");
    const split = encoder.encode("你好");
    expect(decodeUtf8Preview(split.slice(0, 4), true)).toBe("你");
    expect(decodeUtf8Preview(split.slice(0, 5), true)).toBe("你");
    expect(() => decodeUtf8Preview(split.slice(0, 4), false)).toThrow(PreviewFailure);
    expect(() => decodeUtf8Preview(new Uint8Array([0xff, 0xfe, 0x41, 0x00]), false)).toThrow(
      PreviewFailure,
    );
    expect(() => decodeUtf8Preview(new Uint8Array([0x41, 0x00, 0x42]), false)).toThrow(
      PreviewFailure,
    );
    expect(() => decodeUtf8Preview(new Uint8Array([0xff, 0xff, 0xff]), false)).toThrow(
      PreviewFailure,
    );
  });
  test("text preview requests Range and If-Match and caps an ignored 200 response at 2 MiB", async () => {
    const textFile: Resource = {
      ...file,
      id: "text-1",
      name: "large.txt",
      contentType: "text/plain",
      size: 3 * 1024 * 1024,
    };
    let seenHeaders: Headers | null = null;
    let seenUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(64 * 1024).fill(97);
          for (let i = 0; i < 48; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Length": String(3 * 1024 * 1024), ETag: textFile.etag! },
      });
    }) as unknown as typeof fetch;
    const result = await readTextPreview(textFile, { kind: "text" });
    expect(seenUrl).toBe(`/api/v1/resources/text-1/content`);
    expect(seenHeaders!.get("Range")).toBe(`bytes=0-${2 * 1024 * 1024 - 1}`);
    expect(seenHeaders!.get("If-Match")).toBe('"version-1"');
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(2 * 1024 * 1024);
    expect(result.text.startsWith("aaaa")).toBe(true);
  });
  test("empty text skips Range and rejects invalid UTF-8 as an encoding error", async () => {
    const empty: Resource = {
      ...file,
      id: "empty-1",
      name: "empty.txt",
      contentType: "text/plain",
      size: 0,
    };
    let range: string | null = "sentinel";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      range = new Headers(init?.headers).get("Range");
      return new Response(new Uint8Array(), { status: 200, headers: { ETag: empty.etag! } });
    }) as unknown as typeof fetch;
    const result = await readTextPreview(empty, { kind: "text" });
    expect(range).toBeNull();
    expect(result.text).toBe("");
    expect(result.truncated).toBe(false);

    const bad: Resource = {
      ...file,
      id: "bad-1",
      name: "bad.txt",
      contentType: "text/plain",
      size: 2,
    };
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0xc3, 0x28]), {
        status: 200,
        headers: { ETag: bad.etag! },
      })) as unknown as typeof fetch;
    const error = await readTextPreview(bad, { kind: "text" }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(PreviewFailure);
    expect(failureFromUnknown(error).kind).toBe("encoding");
  });
});

describe("keyboard, navigation and failure chrome", () => {
  const target = (match: string) =>
    ({
      closest: (selector: string) =>
        selector.split(",").some((part) => part.trim() === match) ? {} : null,
    }) as unknown as Element;
  test("inputs and media controls keep their keys first", () => {
    expect(shouldIgnorePreviewShortcut(target("input"), "ArrowLeft")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("select"), "ArrowRight")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("video"), "ArrowRight")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("audio"), " ")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("[role='slider']"), "ArrowRight")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("[role='tab']"), "ArrowRight")).toBe(true);
    expect(shouldIgnorePreviewShortcut(target("div"), "ArrowLeft")).toBe(false);
    expect(shouldIgnorePreviewShortcut(target("button"), "ArrowRight")).toBe(false);
    expect(shouldIgnorePreviewShortcut(null, "ArrowRight")).toBe(false);
    expect(shouldIgnoreListSpaceShortcut(target("button"))).toBe(true);
    expect(shouldIgnoreListSpaceShortcut(target("input"))).toBe(true);
    expect(shouldIgnoreListSpaceShortcut(target("div"))).toBe(false);
  });
  test("Escape exits fullscreen, then details, then the preview", () => {
    expect(escapeAction({ fullscreen: true, detailsOpen: true })).toBe("exit-fullscreen");
    expect(escapeAction({ fullscreen: false, detailsOpen: true })).toBe("close-details");
    expect(escapeAction({ fullscreen: false, detailsOpen: false })).toBe("close-preview");
  });
  test("switching skips directories, preserves loaded order and clamps at ends", () => {
    const items = [
      { id: "a", kind: "file" },
      { id: "dir", kind: "directory" },
      { id: "b", kind: "file" },
    ];
    const files = previewFileItems(items);
    expect(files.map((item) => item.id)).toEqual(["a", "b"]);
    expect(movePreviewIndex(0, -1, files.length)).toBe(0);
    expect(movePreviewIndex(0, 1, files.length)).toBe(1);
    expect(movePreviewIndex(1, 1, files.length)).toBe(1);
    expect(movePreviewIndex(3, 1, 0)).toBe(0);
  });
  test("failure chrome offers only safe actions and Download where allowed", () => {
    const forbidden = renderToStaticMarkup(
      <PreviewFailureView
        failure={detailsOr("forbidden")}
        resource={file}
        onRetry={() => undefined}
        onReload={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(forbidden).toContain("Access unavailable");
    expect(forbidden).not.toContain(">Download<");
    expect(forbidden).toContain("Back to files");

    const limit = renderToStaticMarkup(
      <PreviewFailureView
        failure={failureDetails("limit")}
        resource={file}
        onRetry={() => undefined}
        onReload={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(limit).toContain("File too large to preview");
    expect(limit).toContain("Download");
    const network = renderToStaticMarkup(
      <PreviewFailureView
        failure={failureDetails("network")}
        resource={file}
        onRetry={() => undefined}
        onReload={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(network).toContain("Retry");
    const updated = renderToStaticMarkup(
      <PreviewFailureView
        failure={failureDetails("updated")}
        resource={file}
        onReload={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(updated).toContain("Reload");
  });
});

function detailsOr(kind: "forbidden") {
  return failureDetails(kind);
}

describe("safe Markdown rendering", () => {
  test("allows only explicit safe link schemes and blocks dangerous/relative links", () => {
    expect(safeMarkdownUrl("https://example.test/path")).toBe("https://example.test/path");
    expect(safeMarkdownUrl("http://example.test")).toBe("http://example.test");
    expect(safeMarkdownUrl("mailto:user@example.test")).toBe("mailto:user@example.test");
    expect(safeMarkdownUrl("#section")).toBe("#section");
    expect(safeMarkdownUrl("javascript:alert(1)")).toBeNull();
    expect(safeMarkdownUrl("java\nscript:alert(1)")).toBeNull();
    expect(safeMarkdownUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeMarkdownUrl("vbscript:msgbox(1)")).toBeNull();
    expect(safeMarkdownUrl("file:///etc/passwd")).toBeNull();
    expect(safeMarkdownUrl("./relative.md")).toBeNull();
  });
  test("renders GFM and never emits raw HTML, scripts, dangerous links or external images", () => {
    const source = [
      "# Heading",
      "",
      "- item one",
      "- item two",
      "",
      "| A | B |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "<script>alert('xss')</script>",
      "",
      "[bad](javascript:alert(1)) [good](https://example.test)",
      "",
      "![remote](https://evil.example.test/pixel.png)",
    ].join("\n");
    const markup = renderToStaticMarkup(<MarkdownBody source={source} />);
    expect(markup).toContain("<h1");
    expect(markup).toContain("Heading");
    expect(markup).toContain("<ul");
    expect(markup).toContain("<table");
    expect(markup).toContain("<pre");
    expect(markup).not.toContain("<script");
    expect(markup).not.toContain("javascript:");
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("evil.example.test/pixel.png");
    expect(markup).toContain("Image not loaded: remote");
    expect(markup).toContain('href="https://example.test"');
    expect(markup).toContain('rel="noopener noreferrer nofollow"');
  });
});

describe("mock workspace preview fixtures", () => {
  test("mock files cover every preview category with readable metadata", () => {
    const state = createMockState();
    const kinds = new Set(state.resources.map((resource) => previewKind(resource)));
    for (const expected of ["image", "pdf", "video", "audio", "text", "markdown"] as const)
      expect(kinds.has(expected)).toBe(true);
    expect(
      state.resources.some(
        (resource) => resource.kind === "directory" && previewKind(resource) === "unsupported",
      ),
    ).toBe(true);
  });
});
