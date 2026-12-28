import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminPublicFile } from "@/lib/api/types";
import { ApiError } from "@/lib/api/client";
import {
  absolutePublicUrl,
  collectPublishedResourceIds,
  fileTypeLabel,
  publicFilesQueryKey,
  publicShareEndpoints,
  publishPublicFileBatch,
} from "./public-files-api";
import { PublishedFilesTable } from "./public-files";
import { buildShareLinkFields } from "./share-dialog";

const published: AdminPublicFile = {
  id: "share-1",
  resourceId: "resource-1",
  name: "guide.pdf",
  kind: "file",
  size: 2048,
  contentType: "application/pdf",
  createdAt: "2026-12-26T08:00:00.000Z",
  modifiedAt: "2026-12-26T08:30:00.000Z",
  etag: '"version-1"',
  publishedAt: "2026-12-26T09:00:00.000Z",
  url: "/api/v1/public/files/share-1",
  contentUrl: "/api/v1/public/files/share-1/content",
  entriesUrl: null,
  ownerId: "user-1",
  ownerUsername: "alice",
  path: "/alice/docs/guide.pdf",
  publishedBy: "admin",
};

const publishedFolder: AdminPublicFile = {
  id: "share-folder-1",
  resourceId: "resource-dir-1",
  name: "docs.v1",
  kind: "directory",
  size: 0,
  contentType: null,
  createdAt: "2026-12-26T08:00:00.000Z",
  modifiedAt: "2026-12-26T08:30:00.000Z",
  etag: '"version-dir-1"',
  publishedAt: "2026-12-26T09:05:00.000Z",
  url: "/api/v1/public/files/share-folder-1",
  contentUrl: null,
  entriesUrl: "/api/v1/public/files/share-folder-1/entries",
  ownerId: "user-1",
  ownerUsername: "alice",
  path: "/alice/docs.v1",
  publishedBy: "admin",
};

describe("public file API helpers", () => {
  test("builds absolute API links from relative endpoint paths", () => {
    expect(absolutePublicUrl(published.url, "https://files.example.org")).toBe(
      "https://files.example.org/api/v1/public/files/share-1",
    );
    expect(absolutePublicUrl(published.contentUrl!, "https://files.example.org")).toBe(
      "https://files.example.org/api/v1/public/files/share-1/content",
    );
    expect(publicShareEndpoints("id/with space", "file")).toEqual({
      url: "/api/v1/public/files/id%2Fwith%20space",
      contentUrl: "/api/v1/public/files/id%2Fwith%20space/content",
      entriesUrl: null,
    });
    expect(publicShareEndpoints("dir-1", "directory")).toEqual({
      url: "/api/v1/public/files/dir-1",
      contentUrl: null,
      entriesUrl: "/api/v1/public/files/dir-1/entries",
    });
  });
  test("derives compact type labels and session-scoped query keys", () => {
    expect(fileTypeLabel(published)).toBe("PDF");
    expect(fileTypeLabel(publishedFolder)).toBe("Folder");
    expect(
      fileTypeLabel({ name: "notes", kind: "file", contentType: "text/plain; charset=utf-8" }),
    ).toBe("text/plain");
    expect(fileTypeLabel({ name: "archive", kind: "file", contentType: null })).toBe("File");
    expect(publicFilesQueryKey("a")).toEqual(["session", "a", "admin", "public-files"]);
    expect(publicFilesQueryKey("a")).not.toEqual(publicFilesQueryKey("b"));
  });
  test("builds share dialog link fields for files and folders", () => {
    expect(buildShareLinkFields("guide.pdf", "file", "s-1").map((f) => [f.label, f.path])).toEqual([
      ["Content URL", "/api/v1/public/files/s-1/content"],
      ["Metadata URL", "/api/v1/public/files/s-1"],
    ]);
    expect(buildShareLinkFields("docs", "directory", "s-2").map((f) => [f.label, f.path])).toEqual([
      ["Folder entries URL", "/api/v1/public/files/s-2/entries"],
      ["Metadata URL", "/api/v1/public/files/s-2"],
    ]);
  });
  test("collects every published page so later pages are not treated as unpublished", async () => {
    const seen: (string | undefined)[] = [];
    const ids = await collectPublishedResourceIds(async (cursor) => {
      seen.push(cursor);
      return cursor === undefined
        ? { files: [{ resourceId: "r-1" }], nextCursor: "page-2" }
        : { files: [{ resourceId: "r-2" }], nextCursor: null };
    });
    expect(seen).toEqual([undefined, "page-2"]);
    expect([...ids]).toEqual(["r-1", "r-2"]);
  });
  test("batch publish continues past 409 already-public conflicts", async () => {
    const attempted: string[] = [];
    const result = await publishPublicFileBatch(["r-1", "r-2"], async (id) => {
      attempted.push(id);
      if (id === "r-1") throw new ApiError(409, "File is already public");
    });
    expect(attempted).toEqual(["r-1", "r-2"]);
    expect(result.published).toEqual(["r-2"]);
    expect(result.alreadyPublic).toEqual(["r-1"]);
    expect(result.remaining).toEqual([]);
    expect(result.failure).toBeNull();
  });
  test("batch publish stops on other failures and keeps remaining work", async () => {
    const result = await publishPublicFileBatch(["r-1", "r-2", "r-3"], async (id) => {
      if (id === "r-2") throw new ApiError(503, "Service unavailable");
    });
    expect(result.published).toEqual(["r-1"]);
    expect(result.remaining).toEqual(["r-2", "r-3"]);
    expect(result.failure?.id).toBe("r-2");
  });
});

describe("published files table", () => {
  test("renders file and folder metadata, public endpoints and safe action controls", () => {
    const markup = renderToStaticMarkup(
      <PublishedFilesTable
        files={[published, publishedFolder]}
        onCopy={() => {}}
        onUnpublish={() => {}}
      />,
    );
    expect(markup).toContain("guide.pdf");
    expect(markup).toContain("/alice/docs/guide.pdf");
    expect(markup).toContain("/api/v1/public/files/share-1");
    expect(markup).toContain('href="/api/v1/public/files/share-1"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain('aria-label="Open metadata for guide.pdf (opens in a new tab)"');
    expect(markup).toContain('aria-label="Copy metadata URL for guide.pdf"');
    expect(markup).toMatch(
      /aria-label="Copy content URL for guide\.pdf"[^>]*>\s*<svg[^>]*\blucide-copy\b/,
    );
    expect(markup).toContain('aria-label="Unpublish guide.pdf"');
    expect(markup).toContain("docs.v1");
    expect(markup).toContain("Folder");
    expect(markup).toContain("/api/v1/public/files/share-folder-1/entries");
    expect(markup).toContain('href="/api/v1/public/files/share-folder-1/entries"');
    expect(markup).toContain('aria-label="Open folder entries for docs.v1 (opens in a new tab)"');
    expect(markup).toContain('aria-label="Copy folder entries URL for docs.v1"');
    expect(markup).toContain('aria-label="Copy metadata URL for docs.v1"');
    expect(markup).toContain('aria-label="Unpublish docs.v1"');
    expect(markup).toContain("—");
    expect(markup).not.toContain("javascript:");
  });
});
