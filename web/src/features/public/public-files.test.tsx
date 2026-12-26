import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminPublicFile } from "@/lib/api/types";
import { absolutePublicUrl, fileTypeLabel, publicFilesQueryKey } from "./public-files-api";
import { PublishedFilesTable } from "./public-files";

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
  ownerId: "user-1",
  ownerUsername: "alice",
  path: "/alice/docs/guide.pdf",
  publishedBy: "admin",
};

describe("public file API helpers", () => {
  test("builds absolute API links from relative endpoint paths", () => {
    expect(absolutePublicUrl(published.url, "https://files.example.org")).toBe(
      "https://files.example.org/api/v1/public/files/share-1",
    );
    expect(absolutePublicUrl(published.contentUrl, "https://files.example.org")).toBe(
      "https://files.example.org/api/v1/public/files/share-1/content",
    );
  });
  test("derives compact type labels and session-scoped query keys", () => {
    expect(fileTypeLabel(published)).toBe("PDF");
    expect(fileTypeLabel({ name: "notes", contentType: "text/plain; charset=utf-8" })).toBe(
      "text/plain",
    );
    expect(fileTypeLabel({ name: "archive", contentType: null })).toBe("File");
    expect(publicFilesQueryKey("a")).toEqual(["session", "a", "admin", "public-files"]);
    expect(publicFilesQueryKey("a")).not.toEqual(publicFilesQueryKey("b"));
  });
});

describe("published files table", () => {
  test("renders metadata, public endpoints and safe action controls", () => {
    const markup = renderToStaticMarkup(
      <PublishedFilesTable files={[published]} onCopy={() => {}} onUnpublish={() => {}} />,
    );
    expect(markup).toContain("guide.pdf");
    expect(markup).toContain("/alice/docs/guide.pdf");
    expect(markup).toContain("/api/v1/public/files/share-1");
    expect(markup).toContain('href="/api/v1/public/files/share-1"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain('aria-label="Open metadata for guide.pdf (opens in a new tab)"');
    expect(markup).toContain('aria-label="Copy metadata URL for guide.pdf"');
    expect(markup).toContain('aria-label="Copy content URL for guide.pdf"');
    expect(markup).toContain('aria-label="Unpublish guide.pdf"');
    expect(markup).not.toContain("javascript:");
  });
});
