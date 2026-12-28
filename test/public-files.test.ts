import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";

const origin = "https://davora.test",
  password = "local-public-files-password";
const cookie = (r: Response) => {
  const value = r.headers.get("Set-Cookie");
  assert.ok(value);
  return value.split(";")[0];
};
type PublicFile = {
  id: string;
  name: string;
  kind: "file" | "directory";
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  etag: string;
  publishedAt: string;
  url: string;
  contentUrl: string | null;
  entriesUrl: string | null;
};
type PublicEntry = {
  name: string;
  path: string;
  kind: "file" | "directory";
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  etag: string;
  url: string;
  contentUrl: string | null;
  entriesUrl: string | null;
};
type PublicBreadcrumb = {
  name: string;
  path: string;
  entriesUrl: string;
};
type PublicEntriesPage = {
  share: PublicFile;
  directory: PublicEntry;
  breadcrumbs: PublicBreadcrumb[];
  items: PublicEntry[];
  nextCursor: string | null;
};
type AdminPublicFile = PublicFile & {
  resourceId: string;
  ownerId: string;
  ownerUsername: string;
  path: string;
  publishedBy: string;
};
type Page<T> = { files: T[]; nextCursor: string | null };
type Item = {
  id: string;
  name: string;
  kind: string;
  etag: string;
  parentId: string | null;
  path: string;
  publicShareId?: string | null;
};

it("admins publish selected files and the public REST API exposes metadata and content until revoked or deleted", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const req = (
      path: string,
      method = "GET",
      data?: object | string,
      session?: string,
      extra: Record<string, string> = {},
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": typeof data === "string" ? "text/plain" : "application/json",
            ...(session ? { Cookie: session } : {}),
            ...extra,
          },
          body: typeof data === "string" ? data : data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const expect = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const json = async <T>(r: Response, status: number) =>
      (await (await expect(r, status)).json()) as T;
    const admin = cookie(
      await expect(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    const adminMe = await json<{
      user: { capabilities: { managePublic: boolean } };
    }>(await req("/auth/me", "GET", undefined, admin), 200);
    assert.equal(adminMe.user.capabilities.managePublic, true);
    await expect(await req("/admin/users", "POST", { username: "alice", password }, admin), 201);
    const alice = cookie(
      await expect(await req("/auth/login", "POST", { username: "alice", password }), 200),
    );
    const aliceMe = await json<{
      user: { capabilities: { managePublic: boolean } };
    }>(await req("/auth/me", "GET", undefined, alice), 200);
    assert.equal(aliceMe.user.capabilities.managePublic, false);
    const list = async (session: string, parentId?: string) =>
      json<{ directory: Item | null; items: Item[] }>(
        await req(
          "/resources" + (parentId ? "?parentId=" + encodeURIComponent(parentId) : ""),
          "GET",
          undefined,
          session,
        ),
        200,
      );
    const aliceRoot = (await list(alice)).items[0];
    await expect(
      await req(
        "/resources/upload?parentId=" +
          encodeURIComponent(aliceRoot.id) +
          "&name=" +
          encodeURIComponent("article.md"),
        "POST",
        "hello public",
        alice,
        { "Content-Type": "text/markdown" },
      ),
      201,
    );
    await expect(
      await req(
        "/resources/upload?parentId=" +
          encodeURIComponent(aliceRoot.id) +
          "&name=" +
          encodeURIComponent("private.txt"),
        "POST",
        "secret notes",
        alice,
      ),
      201,
    );
    await expect(
      await req("/resources", "POST", { parentId: aliceRoot.id, name: "docs" }, alice),
      201,
    );
    const folder = (await list(alice, aliceRoot.id)).items.find((i) => i.name === "docs")!;
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(folder.id) + "&name=nested.txt",
        "POST",
        "nested content",
        alice,
      ),
      201,
    );
    let items = (await list(alice, aliceRoot.id)).items;
    const article = items.find((i) => i.name === "article.md")!;
    const privateFile = items.find((i) => i.name === "private.txt")!;
    const nested = (await list(alice, folder.id)).items[0];

    // Only an administrator can manage public shares, and root spaces cannot be published.
    await expect(await req("/admin/public-files", "GET"), 401);
    await expect(await req("/admin/public-files", "GET", undefined, alice), 403);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }, alice), 403);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }), 401);
    await expect(
      await req("/admin/public-files", "POST", { resourceId: aliceRoot.id }, admin),
      400,
    );
    await expect(await req("/admin/public-files", "POST", { resourceId: "missing" }, admin), 404);
    await expect(await req("/admin/public-files", "POST", {}, admin), 400);
    assert.deepEqual(
      await json<Page<AdminPublicFile>>(
        await req("/admin/public-files", "GET", undefined, admin),
        200,
      ),
      { files: [], nextCursor: null },
    );

    const published = await json<{ publicFile: AdminPublicFile }>(
      await req("/admin/public-files", "POST", { resourceId: article.id }, admin),
      201,
    );
    const share = published.publicFile;
    assert.equal(share.resourceId, article.id);
    assert.equal(share.id.length > 0, true);
    assert.notEqual(share.id, article.id);
    assert.equal(share.name, "article.md");
    assert.equal(share.kind, "file");
    assert.equal(share.size, 12);
    assert.equal(share.contentType, "text/markdown");
    assert.equal(share.ownerUsername, "alice");
    assert.match(share.ownerId, /^[0-9a-f-]{36}$/);
    assert.equal(share.path, "/alice/article.md");
    assert.equal(share.publishedBy, "admin");
    assert.equal(share.etag, article.etag);
    assert.equal(share.url, "/api/v1/public/files/" + encodeURIComponent(share.id));
    assert.equal(share.contentUrl, share.url + "/content");
    assert.equal(share.entriesUrl, null);
    assert.ok(Date.parse(share.publishedAt) > 0);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }, admin), 409);

    // Admins see publicShareId on resource listings and details; regular users do not.
    const adminAliceItems = (await list(admin, aliceRoot.id)).items;
    assert.equal(adminAliceItems.find((i) => i.id === article.id)?.publicShareId, share.id);
    assert.equal(adminAliceItems.find((i) => i.id === privateFile.id)?.publicShareId, null);
    const adminDetail = await json<{ resource: Item }>(
      await req("/resources/" + encodeURIComponent(article.id), "GET", undefined, admin),
      200,
    );
    assert.equal(adminDetail.resource.publicShareId, share.id);
    const aliceAliceItems = (await list(alice, aliceRoot.id)).items;
    assert.equal("publicShareId" in aliceAliceItems.find((i) => i.id === article.id)!, false);
    const aliceDetail = await json<{ resource: Item }>(
      await req("/resources/" + encodeURIComponent(article.id), "GET", undefined, alice),
      200,
    );
    assert.equal("publicShareId" in aliceDetail.resource, false);

    // The public endpoints never use an account or session.
    const publicList = await expect(await req("/public/files"), 200);
    assert.equal(publicList.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(publicList.headers.get("Cache-Control"), "no-store");
    const listed = await json<Page<PublicFile>>(publicList.clone(), 200);
    assert.equal(listed.files.length, 1);
    assert.deepEqual(listed.files[0], {
      id: share.id,
      name: "article.md",
      kind: "file",
      size: 12,
      contentType: "text/markdown",
      createdAt: share.createdAt,
      modifiedAt: share.modifiedAt,
      etag: share.etag,
      publishedAt: share.publishedAt,
      url: share.url,
      contentUrl: share.contentUrl,
      entriesUrl: null,
    });
    // File shares reject folder endpoints and ?path=.
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/entries"), 400);
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/item"), 400);
    await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/content?path=/article.md"),
      400,
    );
    assert.equal("resourceId" in listed.files[0]!, false);
    assert.equal("path" in listed.files[0]!, false);
    assert.equal("ownerUsername" in listed.files[0]!, false);
    const meta = await expect(await req("/public/files/" + encodeURIComponent(share.id)), 200);
    assert.equal(meta.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await json<{ file: PublicFile }>(meta.clone(), 200), {
      file: listed.files[0],
    });
    await expect(await req("/public/files/missing"), 404);
    await expect(await req("/public/files/" + "x".repeat(200)), 404);
    const content = await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/content"),
      200,
    );
    assert.equal(await content.text(), "hello public");
    assert.equal(content.headers.get("Content-Type"), "text/markdown");
    assert.equal(content.headers.get("ETag"), share.etag);
    assert.equal(content.headers.get("Accept-Ranges"), "bytes");
    assert.equal(
      content.headers.get("Content-Disposition"),
      `attachment; filename="article.md"; filename*=UTF-8''article.md`,
    );
    assert.equal(content.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(content.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(content.headers.get("Cache-Control"), "no-store");
    const range = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          Range: "bytes=0-4",
        },
      ),
      206,
    );
    assert.equal(range.headers.get("Content-Range"), "bytes 0-4/12");
    assert.equal(range.headers.get("Content-Length"), "5");
    assert.equal(await range.text(), "hello");
    const invalidRange = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          Range: "bytes=50-60",
        },
      ),
      416,
    );
    assert.equal(invalidRange.headers.get("Content-Range"), "bytes */12");
    const unchanged = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          "If-None-Match": share.etag,
        },
      ),
      304,
    );
    assert.equal(await unchanged.text(), "");
    const head = await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/content", "HEAD"),
      200,
    );
    assert.equal(head.headers.get("Content-Length"), "12");
    assert.equal(await head.text(), "");
    const headWithRange = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "HEAD",
        undefined,
        undefined,
        { Range: "bytes=0-4" },
      ),
      200,
    );
    assert.equal(headWithRange.headers.get("Content-Length"), "12");
    assert.equal(headWithRange.headers.get("Content-Range"), null);
    assert.equal(await headWithRange.text(), "");
    const multiRange = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        { Range: "bytes=0-1,3-4" },
      ),
      200,
    );
    assert.equal(multiRange.headers.get("Content-Range"), null);
    assert.equal(await multiRange.text(), "hello public");
    const ifRangeHit = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        { Range: "bytes=0-4", "If-Range": share.etag },
      ),
      206,
    );
    assert.equal(await ifRangeHit.text(), "hello");
    const ifRangeDateHit = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          Range: "bytes=0-4",
          "If-Range": new Date(Date.parse(share.modifiedAt) + 1000).toUTCString(),
        },
      ),
      206,
    );
    assert.equal(await ifRangeDateHit.text(), "hello");
    const ifRangeMiss = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        { Range: "bytes=0-4", "If-Range": '"old-version"' },
      ),
      200,
    );
    assert.equal(ifRangeMiss.headers.get("Content-Range"), null);
    assert.equal(await ifRangeMiss.text(), "hello public");
    const ifModifiedSinceHit = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          "If-Modified-Since": new Date(Date.parse(share.modifiedAt) + 1000).toUTCString(),
        },
      ),
      304,
    );
    assert.equal(await ifModifiedSinceHit.text(), "");
    const ifModifiedSinceMiss = await expect(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/content",
        "GET",
        undefined,
        undefined,
        {
          "If-Modified-Since": new Date(Date.parse(share.modifiedAt) - 1000).toUTCString(),
        },
      ),
      200,
    );
    assert.equal(await ifModifiedSinceMiss.text(), "hello public");
    const preflight = await expect(await req("/public/files", "OPTIONS"), 204);
    assert.match(preflight.headers.get("Access-Control-Allow-Methods") ?? "", /GET/);
    await expect(await req("/public/files/missing/content"), 404);

    // Content changes, moves and renames keep the public link and latest metadata.
    const replaced = await expect(
      await req(
        "/resources/" + encodeURIComponent(article.id) + "/content",
        "PUT",
        "updated public body",
        alice,
        { "If-Match": article.etag },
      ),
      204,
    );
    const newEtag = replaced.headers.get("ETag");
    assert.ok(newEtag);
    assert.notEqual(newEtag, article.etag);
    assert.equal(
      await (
        await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/content"), 200)
      ).text(),
      "updated public body",
    );
    const afterReplace = await json<{ file: PublicFile }>(
      await req("/public/files/" + encodeURIComponent(share.id)),
      200,
    );
    assert.equal(afterReplace.file.size, 19);
    assert.equal(afterReplace.file.etag, newEtag);
    await expect(
      await req(
        "/resources/" + encodeURIComponent(article.id),
        "PATCH",
        { name: "published.md" },
        alice,
        { "If-Match": newEtag },
      ),
      201,
    );
    const renamed = await json<{ file: PublicFile }>(
      await req("/public/files/" + encodeURIComponent(share.id)),
      200,
    );
    assert.equal(renamed.file.id, share.id);
    assert.equal(renamed.file.name, "published.md");
    assert.notEqual(renamed.file.etag, newEtag);
    const adminPage = await json<Page<AdminPublicFile>>(
      await req("/admin/public-files", "GET", undefined, admin),
      200,
    );
    assert.equal(adminPage.files[0]!.path, "/alice/published.md");

    // Publish a nested file, verify pagination, then remove its parent directory.
    const nestedPublished = await json<{ publicFile: AdminPublicFile }>(
      await req("/admin/public-files", "POST", { resourceId: nested.id }, admin),
      201,
    );
    const page1 = await json<Page<AdminPublicFile>>(
      await req("/admin/public-files?limit=1", "GET", undefined, admin),
      200,
    );
    assert.equal(page1.files.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await json<Page<AdminPublicFile>>(
      await req(
        "/admin/public-files?limit=1&cursor=" + encodeURIComponent(page1.nextCursor!),
        "GET",
        undefined,
        admin,
      ),
      200,
    );
    assert.equal(page2.files.length, 1);
    assert.notEqual(page2.files[0]!.id, page1.files[0]!.id);
    assert.equal(page2.nextCursor, null);
    await expect(await req("/admin/public-files?limit=0", "GET", undefined, admin), 400);
    await expect(await req("/admin/public-files?cursor=not*valid", "GET", undefined, admin), 400);
    const publicPaged = await json<Page<PublicFile>>(
      await req("/public/files?limit=1&cursor=" + encodeURIComponent(page1.nextCursor!)),
      200,
    );
    assert.equal(publicPaged.files.length, 1);
    assert.equal(publicPaged.nextCursor, null);

    // Unpublish one share explicitly; delete the other through its file tree.
    const unpublish = await expect(
      await req("/admin/public-files/" + encodeURIComponent(share.id), "DELETE", undefined, admin),
      204,
    );
    assert.equal(unpublish.headers.get("Access-Control-Allow-Origin"), null);
    await expect(
      await req("/admin/public-files/" + encodeURIComponent(share.id), "DELETE", undefined, admin),
      404,
    );
    await expect(await req("/public/files/" + encodeURIComponent(share.id)), 404);
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/content"), 404);
    const currentFolder = (await list(alice, aliceRoot.id)).items.find((i) => i.id === folder.id)!;
    await expect(
      await req("/resources/" + encodeURIComponent(folder.id), "DELETE", undefined, alice, {
        "If-Match": currentFolder.etag,
      }),
      204,
    );
    await expect(
      await req("/public/files/" + encodeURIComponent(nestedPublished.publicFile.id)),
      404,
    );
    assert.deepEqual(
      await json<Page<AdminPublicFile>>(
        await req("/admin/public-files", "GET", undefined, admin),
        200,
      ),
      { files: [], nextCursor: null },
    );
    const audit = await json<{ events: { kind: string; subjectId: string | null }[] }>(
      await req("/admin/audit?limit=100", "GET", undefined, admin),
      200,
    );
    const publishedEvents = audit.events.filter((e) => e.kind === "public_file.published");
    assert.equal(publishedEvents.length, 2);
    assert.ok(publishedEvents.some((e) => e.subjectId === article.id));
    const unpublishedEvents = audit.events.filter((e) => e.kind === "public_file.unpublished");
    assert.equal(unpublishedEvents.length, 2);
    assert.ok(unpublishedEvents.some((e) => e.subjectId === nested.id));
    await expect(
      await req("/admin/public-files", "POST", { resourceId: privateFile.id }, alice),
      403,
    );
  } finally {
    await dispose();
  }
});

it("admins publish folders and the public REST API browses nested directories safely until renamed, revoked or deleted", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const req = (
      path: string,
      method = "GET",
      data?: object | string,
      session?: string,
      extra: Record<string, string> = {},
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": typeof data === "string" ? "text/plain" : "application/json",
            ...(session ? { Cookie: session } : {}),
            ...extra,
          },
          body: typeof data === "string" ? data : data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const expect = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const json = async <T>(r: Response, status: number) =>
      (await (await expect(r, status)).json()) as T;
    const list = async (session: string, parentId?: string) =>
      json<{ directory: Item | null; items: Item[] }>(
        await req(
          "/resources" + (parentId ? "?parentId=" + encodeURIComponent(parentId) : ""),
          "GET",
          undefined,
          session,
        ),
        200,
      );
    const admin = cookie(
      await expect(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    await expect(await req("/admin/users", "POST", { username: "alice", password }, admin), 201);
    const alice = cookie(
      await expect(await req("/auth/login", "POST", { username: "alice", password }), 200),
    );
    const aliceRoot = (await list(alice)).items[0];
    // Root spaces remain non-shareable.
    await expect(
      await req("/admin/public-files", "POST", { resourceId: aliceRoot.id }, admin),
      400,
    );

    // Create /docs (shared) and sibling /docs-private (must stay inaccessible).
    await expect(
      await req("/resources", "POST", { parentId: aliceRoot.id, name: "docs" }, alice),
      201,
    );
    await expect(
      await req("/resources", "POST", { parentId: aliceRoot.id, name: "docs-private" }, alice),
      201,
    );
    let rootItems = (await list(alice, aliceRoot.id)).items;
    const docs = rootItems.find((i) => i.name === "docs")!;
    const docsPrivate = rootItems.find((i) => i.name === "docs-private")!;
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(docsPrivate.id) + "&name=secret.txt",
        "POST",
        "top secret",
        alice,
      ),
      201,
    );
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(docs.id) + "&name=alpha.txt",
        "POST",
        "alpha",
        alice,
      ),
      201,
    );
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(docs.id) + "&name=zeta.txt",
        "POST",
        "zeta-longer-body",
        alice,
      ),
      201,
    );
    await expect(
      await req("/resources", "POST", { parentId: docs.id, name: "guides" }, alice),
      201,
    );
    const guides = (await list(alice, docs.id)).items.find((i) => i.name === "guides")!;
    await expect(
      await req("/resources", "POST", { parentId: guides.id, name: "deep" }, alice),
      201,
    );
    const deep = (await list(alice, guides.id)).items.find((i) => i.name === "deep")!;
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(deep.id) + "&name=manual.md",
        "POST",
        "# Deep manual",
        alice,
        { "Content-Type": "text/markdown" },
      ),
      201,
    );
    const manual = (await list(alice, deep.id)).items[0];

    const published = await json<{ publicFile: AdminPublicFile }>(
      await req("/admin/public-files", "POST", { resourceId: docs.id }, admin),
      201,
    );
    const share = published.publicFile;
    assert.equal(share.kind, "directory");
    assert.equal(share.contentUrl, null);
    assert.equal(
      share.entriesUrl,
      "/api/v1/public/files/" + encodeURIComponent(share.id) + "/entries",
    );
    assert.equal(share.path, "/alice/docs");

    // Admin resource views include publicShareId on the shared folder; category listing works too.
    const adminDocsItem = (await list(admin, aliceRoot.id)).items.find((i) => i.id === docs.id)!;
    assert.equal(adminDocsItem.publicShareId, share.id);
    const adminCategories = await json<{ items: Item[] }>(
      await req("/resources/categories/documents", "GET", undefined, admin),
      200,
    );
    assert.equal(adminCategories.items.find((i) => i.id === manual.id)?.publicShareId, null);
    const aliceCategories = await json<{ items: Item[] }>(
      await req("/resources/categories/documents", "GET", undefined, alice),
      200,
    );
    assert.equal("publicShareId" in aliceCategories.items.find((i) => i.id === manual.id)!, false);

    // Public list includes the folder share without internal identifiers.
    const publicList = await json<Page<PublicFile>>(await req("/public/files"), 200);
    assert.equal(publicList.files.length, 1);
    assert.equal(publicList.files[0]!.kind, "directory");
    assert.equal(publicList.files[0]!.contentUrl, null);
    assert.equal(publicList.files[0]!.entriesUrl, share.entriesUrl);
    assert.equal("resourceId" in publicList.files[0]!, false);
    assert.equal("ownerUsername" in publicList.files[0]!, false);

    // Browse root entries, pagination, sorting, and ensure cursors never leak internal resource IDs.
    const page1 = await json<PublicEntriesPage>(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/entries?limit=2&sort=name&order=asc",
      ),
      200,
    );
    assert.equal(page1.share.id, share.id);
    assert.equal(page1.directory.path, "/");
    assert.deepEqual(page1.breadcrumbs, [
      { name: "docs", path: "/", entriesUrl: share.entriesUrl! },
    ]);
    assert.deepEqual(
      page1.items.map((i) => i.name),
      ["alpha.txt", "guides"],
    );
    assert.equal("resourceId" in page1.items[0]!, false);
    assert.equal("ownerUsername" in page1.items[0]!, false);
    assert.equal(page1.items[0]!.path, "/alpha.txt");
    assert.equal(
      page1.items[0]!.contentUrl,
      "/api/v1/public/files/" + encodeURIComponent(share.id) + "/content?path=%2Falpha.txt",
    );
    assert.equal(page1.items[0]!.entriesUrl, null);
    assert.equal(page1.items[1]!.contentUrl, null);
    assert.equal(
      page1.items[1]!.entriesUrl,
      "/api/v1/public/files/" + encodeURIComponent(share.id) + "/entries?path=%2Fguides",
    );
    assert.ok(page1.nextCursor);
    const decodedCursor = JSON.parse(
      Buffer.from(page1.nextCursor!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    assert.equal("id" in decodedCursor, false);
    assert.equal("path" in decodedCursor, false);
    assert.equal(typeof decodedCursor.pathHash, "string");
    assert.equal(decodedCursor.name, "guides");

    const page2 = await json<PublicEntriesPage>(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/entries?limit=2&sort=name&order=asc&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      200,
    );
    assert.deepEqual(
      page2.items.map((i) => i.name),
      ["zeta.txt"],
    );
    assert.equal(page2.nextCursor, null);

    // Cursor mismatch for a different sort or path is rejected.
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/entries?limit=2&sort=size&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      400,
    );
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/entries?path=/guides&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      400,
    );

    const bySizeDesc = await json<PublicEntriesPage>(
      await req("/public/files/" + encodeURIComponent(share.id) + "/entries?sort=size&order=desc"),
      200,
    );
    assert.deepEqual(
      bySizeDesc.items.map((i) => i.name),
      ["zeta.txt", "alpha.txt", "guides"],
    );

    // Nested folder listing works with or without leading slash.
    const nested = await json<PublicEntriesPage>(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/entries?path=" +
          encodeURIComponent("/guides/deep"),
      ),
      200,
    );
    assert.deepEqual(
      nested.breadcrumbs.map((b) => b.path),
      ["/", "/guides", "/guides/deep"],
    );
    assert.deepEqual(
      nested.items.map((i) => i.path),
      ["/guides/deep/manual.md"],
    );
    const nestedNoSlash = await json<PublicEntriesPage>(
      await req("/public/files/" + encodeURIComponent(share.id) + "/entries?path=guides/deep"),
      200,
    );
    assert.equal(nestedNoSlash.directory.path, "/guides/deep");

    // Item metadata endpoint works for root, subfolder, and nested file.
    const rootItem = await json<{ share: PublicFile; item: PublicEntry }>(
      await req("/public/files/" + encodeURIComponent(share.id) + "/item"),
      200,
    );
    assert.equal(rootItem.item.path, "/");
    assert.equal(rootItem.item.kind, "directory");
    const subItem = await json<{ share: PublicFile; item: PublicEntry }>(
      await req("/public/files/" + encodeURIComponent(share.id) + "/item?path=/guides/deep"),
      200,
    );
    assert.equal(subItem.item.kind, "directory");
    const fileItem = await json<{ share: PublicFile; item: PublicEntry }>(
      await req(
        "/public/files/" + encodeURIComponent(share.id) + "/item?path=/guides/deep/manual.md",
      ),
      200,
    );
    assert.equal(fileItem.item.kind, "file");
    assert.equal(fileItem.item.contentType, "text/markdown");

    // Content download supports Range, If-None-Match, HEAD, and CORS.
    const manualPath =
      "/public/files/" +
      encodeURIComponent(share.id) +
      "/content?path=%2Fguides%2Fdeep%2Fmanual.md";
    const manualRes = await expect(await req(manualPath), 200);
    assert.equal(manualRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(
      manualRes.headers.get("Content-Disposition"),
      `attachment; filename="manual.md"; filename*=UTF-8''manual.md`,
    );
    assert.equal(manualRes.headers.get("Content-Type"), "text/markdown");
    assert.equal(await manualRes.text(), "# Deep manual");
    const manualRange = await expect(
      await req(manualPath, "GET", undefined, undefined, { Range: "bytes=0-5" }),
      206,
    );
    assert.equal(manualRange.headers.get("Content-Range"), "bytes 0-5/13");
    assert.equal(
      manualRange.headers.get("Content-Disposition"),
      manualRes.headers.get("Content-Disposition"),
    );
    assert.equal(await manualRange.text(), "# Deep");
    await expect(
      await req(manualPath, "GET", undefined, undefined, { "If-None-Match": fileItem.item.etag }),
      304,
    );
    const manualHead = await expect(await req(manualPath, "HEAD"), 200);
    assert.equal(manualHead.headers.get("Content-Length"), "13");
    assert.equal(
      manualHead.headers.get("Content-Disposition"),
      manualRes.headers.get("Content-Disposition"),
    );
    assert.equal(await manualHead.text(), "");
    await expect(
      await req(manualPath, "GET", undefined, undefined, { Range: "bytes=99-120" }),
      416,
    );

    // Path traversal, malformed paths, sibling prefix escapes, and mismatched kinds fail closed.
    for (const badPath of ["../docs-private/secret.txt", "/a//b", "guides\\deep", ""]) {
      await expect(
        await req(
          "/public/files/" +
            encodeURIComponent(share.id) +
            "/entries?path=" +
            encodeURIComponent(badPath),
        ),
        400,
      );
      await expect(
        await req(
          "/public/files/" +
            encodeURIComponent(share.id) +
            "/content?path=" +
            encodeURIComponent(badPath),
        ),
        400,
      );
    }
    // Single-encoded dot-dot is decoded once by the query parser and rejected as 400.
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/entries?path=/%2e%2e/docs-private/secret.txt",
      ),
      400,
    );
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/content?path=/%2e%2e/docs-private/secret.txt",
      ),
      400,
    );
    // Double-encoded dot-dot stays literal after one decode and can never escape the folder.
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/content?path=" +
          encodeURIComponent("/%2e%2e/docs-private/secret.txt"),
      ),
      404,
    );
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/content"), 400);
    await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/content?path=/guides"),
      400,
    );
    await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/entries?path=/alpha.txt"),
      400,
    );
    await expect(
      await req("/public/files/" + encodeURIComponent(share.id) + "/item?path=/missing"),
      404,
    );

    // Live updates inside the folder and folder rename keep the same share ID valid.
    await expect(
      await req(
        "/resources/upload?parentId=" + encodeURIComponent(docs.id) + "&name=added.txt",
        "POST",
        "fresh",
        alice,
      ),
      201,
    );
    const afterAdd = await json<PublicEntriesPage>(
      await req("/public/files/" + encodeURIComponent(share.id) + "/entries"),
      200,
    );
    assert.ok(afterAdd.items.some((i) => i.name === "added.txt"));
    const latestDocs = (await list(alice, aliceRoot.id)).items.find((i) => i.id === docs.id)!;
    await expect(
      await req("/resources/" + encodeURIComponent(docs.id), "PATCH", { name: "handbook" }, alice, {
        "If-Match": latestDocs.etag,
      }),
      201,
    );
    const renamedMeta = await json<{ file: PublicFile }>(
      await req("/public/files/" + encodeURIComponent(share.id)),
      200,
    );
    assert.equal(renamedMeta.file.name, "handbook");
    assert.equal(
      await (
        await expect(
          await req(
            "/public/files/" +
              encodeURIComponent(share.id) +
              "/content?path=%2Fguides%2Fdeep%2Fmanual.md",
          ),
          200,
        )
      ).text(),
      "# Deep manual",
    );

    // Deleting the shared folder revokes every public endpoint immediately.
    rootItems = (await list(alice, aliceRoot.id)).items;
    const handbook = rootItems.find((i) => i.id === docs.id)!;
    await expect(
      await req("/resources/" + encodeURIComponent(docs.id), "DELETE", undefined, alice, {
        "If-Match": handbook.etag,
      }),
      204,
    );
    await expect(await req("/public/files/" + encodeURIComponent(share.id)), 404);
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/entries"), 404);
    await expect(await req("/public/files/" + encodeURIComponent(share.id) + "/item"), 404);
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(share.id) +
          "/content?path=%2Fguides%2Fdeep%2Fmanual.md",
      ),
      404,
    );
  } finally {
    await dispose();
  }
});

it("paginates deep multibyte folder paths using fixed-length pathHash cursors", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const req = (path: string, method = "GET", data?: object | string, session?: string) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type": typeof data === "string" ? "text/plain" : "application/json",
            ...(session ? { Cookie: session } : {}),
          },
          body: typeof data === "string" ? data : data ? JSON.stringify(data) : undefined,
        },
        env,
      );
    const expect = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const json = async <T>(r: Response, status: number) =>
      (await (await expect(r, status)).json()) as T;
    const list = async (session: string, parentId?: string) =>
      json<{ directory: Item | null; items: Item[] }>(
        await req(
          "/resources" + (parentId ? "?parentId=" + encodeURIComponent(parentId) : ""),
          "GET",
          undefined,
          session,
        ),
        200,
      );
    const admin = cookie(
      await expect(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    const adminRoot = (await list(admin)).items[0];
    await expect(
      await req("/resources", "POST", { parentId: adminRoot.id, name: "docs" }, admin),
      201,
    );
    const docs = (await list(admin, adminRoot.id)).items.find((i) => i.name === "docs")!;
    const published = await json<{ publicFile: AdminPublicFile }>(
      await req("/admin/public-files", "POST", { resourceId: docs.id }, admin),
      201,
    );
    const shareId = published.publicFile.id;

    let parentId = docs.id;
    const segments: string[] = [];
    for (let i = 0; i < 14; i++) {
      const segment = `${String(i).padStart(2, "0")}${"汉".repeat(78)}`;
      assert.equal(new TextEncoder().encode(segment).byteLength, 236);
      await expect(await req("/resources", "POST", { parentId, name: segment }, admin), 201);
      const created = (await list(admin, parentId)).items.find((item) => item.name === segment)!;
      parentId = created.id;
      segments.push(segment);
    }
    const deepPath = "/" + segments.join("/");
    const parentPath = "/" + segments.slice(0, -1).join("/");
    assert.ok(deepPath.length > 1100);
    assert.ok(new TextEncoder().encode(deepPath).byteLength > 3300);

    for (const fileName of ["第一份.txt", "第二份.txt"]) {
      await expect(
        await req(
          "/resources/upload?parentId=" +
            encodeURIComponent(parentId) +
            "&name=" +
            encodeURIComponent(fileName),
          "POST",
          fileName,
          admin,
        ),
        201,
      );
    }

    const page1 = await json<PublicEntriesPage>(
      await req(
        "/public/files/" +
          encodeURIComponent(shareId) +
          "/entries?path=" +
          encodeURIComponent(deepPath) +
          "&limit=1&sort=name&order=asc",
      ),
      200,
    );
    assert.deepEqual(
      page1.items.map((item) => item.name),
      ["第一份.txt"],
    );
    assert.ok(page1.nextCursor);
    const download = await expect(
      await req(page1.items[0]!.contentUrl!.slice("/api/v1".length)),
      200,
    );
    assert.equal(
      download.headers.get("Content-Disposition"),
      `attachment; filename="___.txt"; filename*=UTF-8''${encodeURIComponent("第一份.txt")}`,
    );
    assert.ok(page1.nextCursor!.length < 4096);
    const decoded = JSON.parse(
      Buffer.from(page1.nextCursor!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    assert.equal("id" in decoded, false);
    assert.equal("path" in decoded, false);
    assert.match(String(decoded.pathHash), /^[a-f0-9]{64}$/);

    const page2 = await json<PublicEntriesPage>(
      await req(
        "/public/files/" +
          encodeURIComponent(shareId) +
          "/entries?path=" +
          encodeURIComponent(deepPath) +
          "&limit=1&sort=name&order=asc&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      200,
    );
    assert.deepEqual(
      page2.items.map((item) => item.name),
      ["第二份.txt"],
    );
    assert.equal(page2.nextCursor, null);

    // Reusing the cursor against the parent folder or share root must still fail with 400.
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(shareId) +
          "/entries?path=" +
          encodeURIComponent(parentPath) +
          "&limit=1&sort=name&order=asc&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      400,
    );
    await expect(
      await req(
        "/public/files/" +
          encodeURIComponent(shareId) +
          "/entries?limit=1&sort=name&order=asc&cursor=" +
          encodeURIComponent(page1.nextCursor!),
      ),
      400,
    );
  } finally {
    await dispose();
  }
});
