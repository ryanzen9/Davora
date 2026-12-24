import { it } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
const origin = "https://davora.test",
  password = "local-resources-password";
const cookie = (r: Response) => {
  const v = r.headers.get("Set-Cookie");
  assert.ok(v);
  return v.split(";")[0];
};
type Meta = {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  kind: string;
  etag: string;
  permission: string;
};
type List = {
  items: Meta[];
  directory: Meta | null;
  breadcrumbs: { id: string; name: string }[];
  nextCursor: string | null;
};
it("unified REST and WebDAV resource operations preserve IDs, permissions, locks and change history", async () => {
  const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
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
    const create = async (username: string) =>
      (
        await json<{ user: { id: string } }>(
          await req("/admin/users", "POST", { username, password }, admin),
          201,
        )
      ).user.id;
    const alice = await create("alice"),
      bob = await create("bob");
    const login = async (username: string) =>
      cookie(await expect(await req("/auth/login", "POST", { username, password }), 200));
    const a = await login("alice"),
      b = await login("bob");
    const list = async (session: string, parentId?: string, query = "") =>
      json<List>(
        await req(
          "/resources" +
            (parentId
              ? "?parentId=" + encodeURIComponent(parentId) + (query ? "&" + query : "")
              : query
                ? "?" + query
                : ""),
          "GET",
          undefined,
          session,
        ),
        200,
      );
    const global = await list(admin);
    assert.equal(global.items.length, 3);
    assert.ok(global.items.some((x) => x.path === "/alice"));
    const root = (await list(a)).items[0];
    assert.equal(root.path, "/");
    assert.equal(root.parentId, null);
    const bobRoot = (await list(b)).items[0];
    assert.notEqual(root.id, bobRoot.id);
    await expect(await req("/resources/" + bobRoot.id, "GET", undefined, a), 404);
    await expect(
      await req("/resources", "POST", { parentId: bobRoot.id, name: "forbidden" }, a),
      404,
    );
    await expect(await req("/resources", "POST", { parentId: root.id, name: "../oops" }, a), 400);
    await expect(await req("/resources", "POST", { parentId: root.id, name: "📁 文档" }, a), 201);
    const folder = (await list(a, root.id)).items[0];
    assert.equal(folder.name, "📁 文档");
    await expect(
      await req(
        "/resources/upload?parentId=" + folder.id + "&name=" + encodeURIComponent("b.txt"),
        "POST",
        "first bytes",
        a,
      ),
      201,
    );
    await expect(
      await req("/resources/upload?parentId=" + folder.id + "&name=a.txt", "POST", "second", a),
      201,
    );
    await expect(
      await req("/resources/upload?parentId=" + folder.id + "&name=a.txt", "POST", "duplicate", a),
      412,
    );
    const first = await list(a, folder.id, "limit=1&sort=name");
    assert.equal(first.items[0].name, "a.txt");
    assert.ok(first.nextCursor);
    const second = await list(a, folder.id, "limit=1&sort=name&cursor=" + first.nextCursor);
    assert.equal(second.items[0].name, "b.txt");
    assert.deepEqual(
      second.breadcrumbs.map((x) => x.id),
      [root.id, folder.id],
    );
    let file = second.items[0];
    await expect(
      await req("/resources/" + file.id + "/content", "PUT", "bad", a, {
        "If-Match": file.etag,
        "Content-Range": "bytes 0-2/11",
      }),
      400,
    );
    assert.equal(
      await (
        await expect(await req("/resources/" + file.id + "/content", "GET", undefined, a), 200)
      ).text(),
      "first bytes",
    );
    const download = await expect(
      await req("/resources/" + file.id + "/content", "GET", undefined, a, { Range: "bytes=0-4" }),
      206,
    );
    assert.equal(await download.text(), "first");
    await expect(await req("/resources/" + file.id + "/content", "PUT", "missing etag", a), 428);
    await expect(
      await req("/resources/" + file.id + "/content", "PUT", "stale", a, { "If-Match": '"wrong"' }),
      412,
    );
    await expect(
      await req("/resources/" + file.id + "/content", "PUT", "updated", a, {
        "If-Match": file.etag,
      }),
      204,
    );
    file = (
      await json<{ resource: Meta }>(await req("/resources/" + file.id, "GET", undefined, a), 200)
    ).resource;
    const secret = (
      await json<{ credential: { secret: string } }>(
        await req("/credentials", "POST", { scope: "/", label: "DAV", permission: "write" }, a),
        201,
      )
    ).credential.secret;
    const dav = (method: string, path: string, body?: string, extra: Record<string, string> = {}) =>
      app.request(
        origin + "/dav" + path,
        { method, headers: { Authorization: "Basic " + btoa("alice:" + secret), ...extra }, body },
        env,
      );
    assert.equal(
      await (
        await expect(await dav("GET", "/" + encodeURIComponent(folder.name) + "/b.txt"), 200)
      ).text(),
      "updated",
    );
    await expect(
      await dav("PUT", "/" + encodeURIComponent(folder.name) + "/c.txt", "DAV file"),
      201,
    );
    assert.ok((await list(a, folder.id)).items.some((x) => x.name === "c.txt"));
    await expect(
      await req("/resources/" + file.id, "PATCH", { name: "renamed.txt" }, a, {
        "If-Match": file.etag,
      }),
      201,
    );
    const moved = (
      await json<{ resource: Meta }>(await req("/resources/" + file.id, "GET", undefined, a), 200)
    ).resource;
    assert.equal(moved.id, file.id);
    assert.equal(moved.name, "renamed.txt");
    await expect(
      await req(
        "/resources/" + moved.id + "/copy",
        "POST",
        { parentId: folder.id, name: "duplicate.txt" },
        a,
      ),
      201,
    );
    const duplicate = (await list(a, folder.id)).items.find((x) => x.name === "duplicate.txt");
    assert.ok(duplicate);
    assert.notEqual(duplicate.id, moved.id);
    await expect(
      await req("/resources/" + duplicate.id, "DELETE", undefined, a, {
        "If-Match": duplicate.etag,
      }),
      204,
    );
    await expect(await req("/resources/" + duplicate.id, "GET", undefined, a), 404);
    const lock = await dav(
      "LOCK",
      "/" + encodeURIComponent(folder.name) + "/renamed.txt",
      '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>',
      { "Content-Type": "application/xml" },
    );
    assert.equal(lock.status, 200, await lock.clone().text());
    await expect(
      await req("/resources/" + moved.id + "/content", "PUT", "locked", a, {
        "If-Match": moved.etag,
      }),
      423,
    );
    const history = await app.request(
      origin + "/api/sync/changes",
      { headers: { Authorization: "Basic " + btoa("alice:" + secret) } },
      env,
    );
    assert.equal(history.status, 200);
    assert.match(await history.text(), /renamed.txt/);
    const grant = (
      await json<{ grant: { id: string } }>(
        await req(
          "/admin/users/" + bob + "/grants",
          "POST",
          { resourceId: folder.id, permission: "read" },
          admin,
        ),
        201,
      )
    ).grant;
    const shared = (await list(b)).items.find((x) => x.id === folder.id)!;
    assert.equal(shared.path, "/");
    assert.equal(shared.parentId, null);
    const sharedChildren = await list(b, folder.id);
    assert.equal(sharedChildren.breadcrumbs.length, 1);
    assert.equal(sharedChildren.directory?.path, "/");
    await expect(await req("/resources/" + root.id, "GET", undefined, b), 404);
    await expect(
      await req("/resources", "POST", { parentId: folder.id, name: "readonly" }, b),
      403,
    );
    await expect(await req("/resources/" + moved.id + "/content", "GET", undefined, b), 200);
    await expect(
      await req(
        "/admin/users/" + bob + "/grants/" + grant.id,
        "PATCH",
        { permission: "write" },
        admin,
      ),
      200,
    );
    await expect(
      await req("/resources", "POST", { parentId: folder.id, name: "shared-write" }, b),
      201,
    );
    assert.ok((await list(a, folder.id)).items.some((x) => x.name === "shared-write"));
    await expect(
      await req("/admin/users/" + bob + "/grants/" + grant.id, "DELETE", undefined, admin),
      204,
    );
    await expect(await req("/resources/" + folder.id, "GET", undefined, b), 404);
    await expect(await req("/resources/" + folder.id, "GET", undefined, admin), 200);
    assert.equal(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM dav_resources WHERE user_id=? AND kind='file'",
      )
        .bind(alice)
        .first("n"),
      3,
    );
  } finally {
    await dispose();
  }
});
