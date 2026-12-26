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
  kind: string;
  size: number;
  contentType: string | null;
  createdAt: string;
  modifiedAt: string;
  etag: string;
  publishedAt: string;
  url: string;
  contentUrl: string;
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

    // Only an administrator can manage public files.
    await expect(await req("/admin/public-files", "GET"), 401);
    await expect(await req("/admin/public-files", "GET", undefined, alice), 403);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }, alice), 403);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }), 401);
    await expect(await req("/admin/public-files", "POST", { resourceId: folder.id }, admin), 400);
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
    assert.ok(Date.parse(share.publishedAt) > 0);
    await expect(await req("/admin/public-files", "POST", { resourceId: article.id }, admin), 409);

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
    });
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
    assert.equal(content.headers.get("Content-Disposition"), "attachment");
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
