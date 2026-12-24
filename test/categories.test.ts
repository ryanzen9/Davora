import { it } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";

const origin = "https://davora.test";
const password = "local-categories-password";
const categories = ["images", "videos", "documents", "other"] as const;
type Category = (typeof categories)[number];
type Counts = Record<Category, number>;
type Resource = {
  id: string;
  name: string;
  path: string;
  parentId: string | null;
  kind: string;
  size: number;
  modifiedAt: string;
  etag: string;
  permission: "read" | "write";
};
type List = {
  items: Resource[];
  directory: Resource | null;
  breadcrumbs: { id: string; name: string }[];
  nextCursor: string | null;
};
function cookie(response: Response) {
  const value = response.headers.get("Set-Cookie");
  assert.ok(value);
  return value.split(";")[0];
}

it("global categories deduplicate fully authorized files, scope paths and permissions, and page by stable category-bound cursors", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
  try {
    await applyMigrations(env.DB);
    const req = (
      path: string,
      method = "GET",
      data?: object | string,
      session?: string,
      extra: Record<string, string> = {},
      requestEnv = env,
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type":
              typeof data === "string" ? "application/octet-stream" : "application/json",
            ...(session ? { Cookie: session } : {}),
            ...extra,
          },
          body: typeof data === "string" ? data : data ? JSON.stringify(data) : undefined,
        },
        requestEnv,
      );
    const expect = async (r: Response, status: number) => {
      assert.equal(r.status, status, await r.clone().text());
      return r;
    };
    const json = async <T>(r: Response, status = 200) =>
      (await (await expect(r, status)).json()) as T;
    const admin = cookie(
      await expect(await req("/setup", "POST", { username: "admin", password }), 201),
    );
    const createUser = async (username: string) =>
      (
        await json<{ user: { id: string } }>(
          await req("/admin/users", "POST", { username, password }, admin),
          201,
        )
      ).user.id;
    const ownerId = await createUser("owner"),
      memberId = await createUser("member");
    await createUser("outsider");
    const login = async (username: string) =>
      cookie(await expect(await req("/auth/login", "POST", { username, password }), 200));
    const owner = await login("owner"),
      member = await login("member"),
      outsider = await login("outsider");
    const list = async (session: string, parentId?: string) =>
      json<List>(
        await req(
          "/resources" + (parentId ? "?" + new URLSearchParams({ parentId }) : ""),
          "GET",
          undefined,
          session,
        ),
      );
    const get = async (session: string, id: string) =>
      (
        await json<{ resource: Resource }>(
          await req("/resources/" + encodeURIComponent(id), "GET", undefined, session),
        )
      ).resource;
    const own = (session: string) => list(session).then((r) => r.items[0].id);
    const ownerRoot = await own(owner),
      memberRoot = await own(member),
      outsiderRoot = await own(outsider);
    async function mk(session: string, parentId: string, name: string) {
      await expect(await req("/resources", "POST", { parentId, name }, session), 201);
      const item = (await list(session, parentId)).items.find((r) => r.name === name);
      assert.ok(item);
      return item;
    }
    async function upload(
      session: string,
      parentId: string,
      name: string,
      type = "application/octet-stream",
    ) {
      await expect(
        await req(
          "/resources/upload?" + new URLSearchParams({ parentId, name }),
          "POST",
          "same",
          session,
          { "Content-Type": type },
        ),
        201,
      );
      const item = (await list(session, parentId)).items.find((r) => r.name === name);
      assert.ok(item);
      return item;
    }
    async function grant(resourceId: string, permission: "read" | "write") {
      return (
        await json<{ grant: { id: string } }>(
          await req(
            "/admin/users/" + memberId + "/grants",
            "POST",
            { resourceId, permission },
            admin,
          ),
          201,
        )
      ).grant.id;
    }
    async function revoke(id: string) {
      await expect(
        await req("/admin/users/" + memberId + "/grants/" + id, "DELETE", undefined, admin),
        204,
      );
    }
    const counts = async (session: string) =>
      (
        await json<{ counts: Counts }>(
          await req("/resources/categories", "GET", undefined, session),
        )
      ).counts;
    async function page(session: string, category: Category, query: Record<string, string> = {}) {
      const qs = new URLSearchParams(query);
      const p = await json<List>(
        await req("/resources/categories/" + category + "?" + qs, "GET", undefined, session),
      );
      assert.equal(p.directory, null);
      assert.deepEqual(p.breadcrumbs, []);
      assert.ok(p.items.every((r) => r.kind === "file"));
      return p;
    }
    const shared = await mk(owner, ownerRoot, "shared"),
      deep = await mk(owner, shared.id, "deep"),
      inner = await mk(owner, deep.id, "inner"),
      fine = await mk(owner, inner.id, "fine");
    const prefix = await mk(owner, ownerRoot, "shared-prefix"),
      hidden = await mk(owner, ownerRoot, "hidden");
    await mk(owner, shared.id, "folder.jpg");
    const photo = await upload(owner, shared.id, "photo.JPG"),
      tied = await upload(owner, deep.id, "photo.JPG"),
      clip = await upload(owner, deep.id, "clip.PNG", "video/mp4"),
      memo = await upload(owner, inner.id, "memo.TXT"),
      doc = await upload(owner, fine.id, "nested.pdf"),
      unknown = await upload(owner, fine.id, "unknown.bin"),
      mimeImage = await upload(owner, fine.id, "phototype.txt", "image/jpeg");
    const prefixPrivate = await upload(owner, prefix.id, "private.JPG");
    const hiddenVideo = await upload(owner, hidden.id, "secret.MP4");
    const pdfMime = await upload(owner, ownerRoot, "report", "application/pdf");
    const my = await upload(member, memberRoot, "my.png");
    const unrelated = await upload(outsider, outsiderRoot, "third.png");
    const gShared = await grant(shared.id, "read"),
      gDeep = await grant(deep.id, "write"),
      gInner = await grant(inner.id, "read"),
      gFine = await grant(fine.id, "write");
    assert.deepEqual(await counts(admin), { images: 6, videos: 2, documents: 3, other: 1 });
    assert.deepEqual(await counts(owner), { images: 4, videos: 2, documents: 3, other: 1 });
    assert.deepEqual(await counts(member), { images: 4, videos: 1, documents: 2, other: 1 });
    assert.deepEqual(await counts(outsider), { images: 1, videos: 0, documents: 0, other: 0 });
    assert.deepEqual((await page(outsider, "videos")).items, []);
    assert.equal((await page(outsider, "videos")).nextCursor, null);
    assert.ok(
      (await page(admin, "documents")).items.some(
        (r) => r.id === pdfMime.id && r.path === "/owner/report",
      ),
    );
    const memberImages = (await page(member, "images")).items;
    assert.deepEqual(
      memberImages.map((r) => r.id).sort(),
      [photo.id, tied.id, mimeImage.id, my.id].sort(),
    );
    assert.ok(!memberImages.some((r) => [prefixPrivate.id, unrelated.id].includes(r.id)));
    assert.ok(!(await page(member, "videos")).items.some((r) => r.id === hiddenVideo.id));
    assert.equal(memberImages.find((r) => r.id === photo.id)?.path, "/photo.JPG");
    assert.equal(memberImages.find((r) => r.id === photo.id)?.permission, "read");
    assert.equal(memberImages.find((r) => r.id === tied.id)?.permission, "write");
    assert.equal(memberImages.find((r) => r.id === mimeImage.id)?.path, "/phototype.txt");
    assert.equal(memberImages.find((r) => r.id === mimeImage.id)?.parentId, fine.id);
    const docs = (await page(member, "documents")).items;
    assert.equal(docs.find((r) => r.id === memo.id)?.path, "/inner/memo.TXT");
    assert.equal(docs.find((r) => r.id === memo.id)?.permission, "write"); // stronger broad grant beats narrow read
    assert.equal(docs.find((r) => r.id === doc.id)?.path, "/nested.pdf"); // deepest of tied write grants
    for (const category of categories) {
      const visible = await page(member, category);
      assert.equal(visible.items.length, (await counts(member))[category]);
      for (const r of visible.items) assert.deepEqual(r, await get(member, r.id));
    }
    // Every sorting mode and direction; equal names/sizes still advance by stable IDs.
    for (const sort of ["name", "size", "modifiedAt"])
      for (const order of ["asc", "desc"]) {
        const full = (await page(member, "images", { sort, order })).items.map((r) => r.id);
        let cursor: string | null = null;
        const ids: string[] = [];
        do {
          const p = await page(member, "images", {
            sort,
            order,
            limit: "1",
            ...(cursor ? { cursor } : {}),
          });
          ids.push(...p.items.map((r) => r.id));
          cursor = p.nextCursor;
          assert.ok(ids.length <= full.length);
        } while (cursor);
        assert.deepEqual(ids, full);
        assert.equal(new Set(ids).size, ids.length);
      }
    const first = await page(member, "images", { limit: "1" });
    assert.ok(first.nextCursor);
    for (const path of [
      "/resources/categories/unknown",
      "/resources/categories/images?limit=0",
      "/resources/categories/images?limit=101",
      "/resources/categories/images?sort=injected",
      "/resources/categories/images?order=sideways",
      "/resources/categories/images?cursor=",
      "/resources/categories/images?cursor=invalid!",
      "/resources/categories/images?parentId=" + shared.id,
      "/resources/categories/videos?cursor=" + first.nextCursor,
      "/resources/categories/images?sort=size&cursor=" + first.nextCursor,
      "/resources/categories/images?order=desc&cursor=" + first.nextCursor,
      "/resources?cursor=" + first.nextCursor,
      "/resources/categories/images?cursor=" +
        Buffer.from(
          JSON.stringify({
            parentId: null,
            category: "images",
            sort: "name",
            order: "asc",
            id: "",
            value: "foo",
          }),
        ).toString("base64url"),
    ])
      await expect(await req(path, "GET", undefined, member), 400);
    const rootsPage = await json<List>(await req("/resources?limit=1", "GET", undefined, member));
    assert.ok(rootsPage.nextCursor);
    await expect(
      await req(
        "/resources/categories/images?cursor=" + rootsPage.nextCursor,
        "GET",
        undefined,
        member,
      ),
      400,
    );
    await expect(await req("/resources/categories", "GET"), 401);
    await expect(await req("/resources/categories/images", "GET"), 401);

    // Permission and metadata must react immediately to revocation, rename and stable-ID moves.
    await revoke(gDeep);
    assert.equal(
      (await page(member, "videos")).items.find((r) => r.id === clip.id)?.permission,
      "read",
    );
    assert.equal(
      (await page(member, "documents")).items.find((r) => r.id === memo.id)?.permission,
      "read",
    );
    assert.equal(
      (await page(member, "documents")).items.find((r) => r.id === doc.id)?.permission,
      "write",
    );
    await revoke(gFine);
    assert.equal(
      (await page(member, "documents")).items.find((r) => r.id === doc.id)?.path,
      "/fine/nested.pdf",
    );
    assert.deepEqual(await counts(member), { images: 4, videos: 1, documents: 2, other: 1 });
    await revoke(gShared);
    assert.deepEqual(await counts(member), { images: 2, videos: 0, documents: 2, other: 1 });
    await expect(
      await req(
        "/resources/" + inner.id,
        "PATCH",
        { parentId: hidden.id, name: "renamed-inner" },
        owner,
        { "If-Match": (await get(owner, inner.id)).etag },
      ),
      201,
    );
    assert.equal(
      (await page(member, "documents")).items.find((r) => r.id === memo.id)?.path,
      "/memo.TXT",
    );
    assert.equal(
      (await page(member, "documents")).items.find((r) => r.id === doc.id)?.path,
      "/fine/nested.pdf",
    );
    await expect(
      await req("/resources/" + unknown.id, "PATCH", { name: "reclassified.PNG" }, owner, {
        "If-Match": (await get(owner, unknown.id)).etag,
      }),
      201,
    );
    assert.deepEqual(await counts(member), { images: 3, videos: 0, documents: 2, other: 0 });
    await expect(
      await req("/resources/" + memo.id, "PATCH", { parentId: hidden.id }, owner, {
        "If-Match": (await get(owner, memo.id)).etag,
      }),
      201,
    );
    assert.deepEqual(await counts(member), { images: 3, videos: 0, documents: 1, other: 0 });
    assert.ok(!(await page(member, "documents")).items.some((r) => r.id === memo.id));
    await revoke(gInner);
    assert.deepEqual(await counts(member), { images: 1, videos: 0, documents: 0, other: 0 });

    // An explicit grant of an entire other space includes that space, not unrelated spaces.
    const rootGrant = await grant(ownerRoot, "read");
    assert.deepEqual(await counts(member), { images: 6, videos: 2, documents: 3, other: 0 });
    assert.ok(
      (await page(member, "images")).items.some(
        (r) => r.id === prefixPrivate.id && r.path === "/shared-prefix/private.JPG",
      ),
    );
    assert.ok(!(await page(member, "images")).items.some((r) => r.id === unrelated.id));
    const grantRaceDB = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!sql.includes("WITH authorization AS")) return statement;
        return {
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              async first() {
                await env.DB.prepare(
                  "UPDATE directory_grants SET revoked_at=CURRENT_TIMESTAMP WHERE id=?",
                )
                  .bind(rootGrant)
                  .run();
                return bound.first();
              },
            };
          },
        };
      },
    } as unknown as D1Database;
    const revokedCounts = await json<{ counts: Counts }>(
      await req("/resources/categories", "GET", undefined, member, {}, { ...env, DB: grantRaceDB }),
    );
    assert.deepEqual(revokedCounts.counts, { images: 1, videos: 0, documents: 0, other: 0 });
    // Force a session to be revoked after middleware succeeds but before the category SELECT.
    let intercepted = false;
    const raceDB = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!sql.includes("WITH authorization AS")) return statement;
        return {
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              async all() {
                intercepted = true;
                await env.DB.prepare("DELETE FROM web_sessions WHERE user_id=?")
                  .bind(memberId)
                  .run();
                return bound.all();
              },
              async first() {
                intercepted = true;
                await env.DB.prepare("DELETE FROM web_sessions WHERE user_id=?")
                  .bind(memberId)
                  .run();
                return bound.first();
              },
            };
          },
        };
      },
    } as unknown as D1Database;
    await expect(
      await req(
        "/resources/categories/images",
        "GET",
        undefined,
        member,
        {},
        { ...env, DB: raceDB },
      ),
      401,
    );
    assert.equal(intercepted, true);
    const freshMember = await login("member");
    intercepted = false;
    await expect(
      await req("/resources/categories", "GET", undefined, freshMember, {}, { ...env, DB: raceDB }),
      401,
    );
    assert.equal(intercepted, true);
    assert.ok(ownerId);
  } finally {
    await dispose();
  }
});
