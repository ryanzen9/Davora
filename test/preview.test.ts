import { it } from "node:test";
import assert from "node:assert/strict";
import { createTestEnv } from "./env.ts";
import app from "../src/index.ts";
import { applyMigrations } from "./migrations.ts";
import {
  IMAGE_PREVIEW_LIMIT,
  PDF_PREVIEW_LIMIT,
  detectPreview,
  previewLimit,
} from "../src/api/preview.ts";

const origin = "https://davora.test";
const password = "local-preview-password";
const cookie = (r: Response) => {
  const v = r.headers.get("Set-Cookie");
  assert.ok(v);
  return v.split(";")[0];
};
const ftyp = (major: string, compatible: string[] = []) => {
  const size = 16 + compatible.length * 4;
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, size);
  bytes.set(new TextEncoder().encode("ftyp" + major), 4);
  compatible.forEach((brand, i) => bytes.set(new TextEncoder().encode(brand), 16 + i * 4));
  return bytes;
};
const samples: {
  name: string;
  mime: string;
  bytes: Uint8Array;
  previewMime: string;
}[] = [
  {
    name: "photo.png",
    mime: "image/png",
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    previewMime: "image/png",
  },
  {
    name: "photo.jpg",
    mime: "image/jpeg",
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    previewMime: "image/jpeg",
  },
  {
    name: "anim.gif",
    mime: "image/gif",
    bytes: new TextEncoder().encode("GIF89a-something"),
    previewMime: "image/gif",
  },
  {
    name: "modern.webp",
    mime: "image/webp",
    bytes: new Uint8Array([
      ...new TextEncoder().encode("RIFF"),
      4,
      0,
      0,
      0,
      ...new TextEncoder().encode("WEBP"),
    ]),
    previewMime: "image/webp",
  },
  {
    name: "bitmap.bmp",
    mime: "image/bmp",
    bytes: new TextEncoder().encode("BM-something"),
    previewMime: "image/bmp",
  },
  {
    name: "next.avif",
    mime: "image/avif",
    bytes: ftyp("avif", ["mif1", "miaf"]),
    previewMime: "image/avif",
  },
  {
    name: "guide.pdf",
    mime: "application/pdf",
    bytes: new TextEncoder().encode("%PDF-1.7\npreview"),
    previewMime: "application/pdf",
  },
  {
    name: "clip.mp4",
    mime: "video/mp4",
    bytes: ftyp("isom", ["iso2", "mp41"]),
    previewMime: "video/mp4",
  },
  {
    name: "clip.mov",
    mime: "video/quicktime",
    bytes: ftyp("qt  ", ["qt  "]),
    previewMime: "video/quicktime",
  },
  {
    name: "clip.webm",
    mime: "video/webm",
    bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]),
    previewMime: "video/webm",
  },
  {
    name: "track.mp3",
    mime: "audio/mpeg",
    bytes: new TextEncoder().encode("ID3-something"),
    previewMime: "audio/mpeg",
  },
  {
    name: "track.wav",
    mime: "audio/wav",
    bytes: new Uint8Array([
      ...new TextEncoder().encode("RIFF"),
      4,
      0,
      0,
      0,
      ...new TextEncoder().encode("WAVE"),
    ]),
    previewMime: "audio/wav",
  },
  {
    name: "track.m4a",
    mime: "audio/mp4",
    bytes: ftyp("M4A ", ["isom"]),
    previewMime: "audio/mp4",
  },
  {
    name: "track.ogg",
    mime: "audio/ogg",
    bytes: new TextEncoder().encode("OggS-something"),
    previewMime: "audio/ogg",
  },
  {
    name: "track.flac",
    mime: "audio/flac",
    bytes: new TextEncoder().encode("fLaC-something"),
    previewMime: "audio/flac",
  },
];

it("preview endpoint verifies media, keeps downloads as attachments and enforces limits and access", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const req = (
      path: string,
      method = "GET",
      data?: object | string | Uint8Array,
      session?: string,
      extra: Record<string, string> = {},
    ) =>
      app.request(
        origin + "/api/v1" + path,
        {
          method,
          headers: {
            Origin: origin,
            "Content-Type":
              typeof data === "string" || data instanceof Uint8Array
                ? "application/octet-stream"
                : "application/json",
            ...(session ? { Cookie: session } : {}),
            ...extra,
          },
          body:
            typeof data === "string" || data instanceof Uint8Array
              ? data
              : data
                ? JSON.stringify(data)
                : undefined,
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
    await create("alice");
    const bob = await create("bob");
    const login = async (username: string) =>
      cookie(await expect(await req("/auth/login", "POST", { username, password }), 200));
    const a = await login("alice");
    const b = await login("bob");
    const root = (
      await json<{ items: { id: string; name: string }[] }>(
        await req("/resources", "GET", undefined, a),
        200,
      )
    ).items[0]!;
    const upload = async (name: string, mime: string, bytes: Uint8Array, session = a) =>
      expect(
        await req(
          "/resources/upload?parentId=" + root.id + "&name=" + encodeURIComponent(name),
          "POST",
          bytes,
          session,
          { "Content-Type": mime },
        ),
        201,
      );
    const list = async (session = a, parentId = root.id) =>
      (
        await json<{ items: { id: string; name: string; etag: string }[] }>(
          await req("/resources?parentId=" + parentId, "GET", undefined, session),
          200,
        )
      ).items;
    const previewPath = (id: string) => "/resources/" + id + "/content?preview=1";
    const uploaded: Record<string, { id: string; etag: string }> = {};
    for (const sample of samples) await upload(sample.name, sample.mime, sample.bytes);
    for (const item of await list()) uploaded[item.name] = { id: item.id, etag: item.etag };

    // Every supported media type is verified from content bytes and served inline
    // only in preview mode. Default downloads and WebDAV stay attachments.
    for (const sample of samples) {
      const preview = await expect(
        await req(previewPath(uploaded[sample.name]!.id), "GET", undefined, a),
        200,
      );
      assert.equal(preview.headers.get("Content-Type"), sample.previewMime, sample.name);
      assert.equal(preview.headers.get("Content-Disposition"), "inline", sample.name);
      assert.equal(preview.headers.get("Cache-Control"), "no-store", sample.name);
      assert.equal(preview.headers.get("X-Content-Type-Options"), "nosniff", sample.name);
      assert.equal(preview.headers.get("Content-Security-Policy"), "sandbox", sample.name);
      assert.deepEqual(new Uint8Array(await preview.arrayBuffer()), sample.bytes, sample.name);

      const download = await expect(
        await req("/resources/" + uploaded[sample.name]!.id + "/content", "GET", undefined, a),
        200,
      );
      assert.equal(download.headers.get("Content-Type"), sample.mime, sample.name);
      assert.equal(download.headers.get("Content-Disposition"), "attachment", sample.name);
      assert.deepEqual(new Uint8Array(await download.arrayBuffer()), sample.bytes, sample.name);
    }

    const photo = uploaded["photo.png"]!;
    const bytes = samples[0]!.bytes;
    const range = await expect(
      await req(previewPath(photo.id), "GET", undefined, a, { Range: "bytes=0-3" }),
      206,
    );
    assert.equal(range.headers.get("Content-Range"), "bytes 0-3/" + bytes.length);
    assert.equal(range.headers.get("Content-Disposition"), "inline");
    assert.deepEqual(new Uint8Array(await range.arrayBuffer()), bytes.slice(0, 4));
    const ifRange = await expect(
      await req(previewPath(photo.id), "GET", undefined, a, {
        Range: "bytes=0-3",
        "If-Range": photo.etag,
      }),
      206,
    );
    assert.equal(ifRange.headers.get("Content-Range"), "bytes 0-3/" + bytes.length);
    const staleIfRange = await expect(
      await req(previewPath(photo.id), "GET", undefined, a, {
        Range: "bytes=0-3",
        "If-Range": '"old-version"',
      }),
      200,
    );
    assert.deepEqual(new Uint8Array(await staleIfRange.arrayBuffer()), bytes);
    await expect(
      await req(previewPath(photo.id), "GET", undefined, a, { "If-Match": '"old-version"' }),
      412,
    );
    const invalidRange = await expect(
      await req(previewPath(photo.id), "GET", undefined, a, { Range: "bytes=999-" }),
      416,
    );
    assert.equal(invalidRange.headers.get("Content-Range"), "bytes */" + bytes.length);

    // Spoofed, conflicting and active format declarations safely degrade.
    const spoofs: [string, string, Uint8Array][] = [
      ["spoof.png", "image/png", new TextEncoder().encode("<html><script>alert(1)</script>")],
      ["image.svg", "image/svg+xml", new TextEncoder().encode("<svg onload=alert(1)>")],
      ["conflict.png", "text/html", bytes],
      ["fake.jpg", "image/jpeg", bytes],
      ["m4a.mp4", "video/mp4", ftyp("M4A ")],
      ["conflict.mp4", "audio/mp4", ftyp("isom")],
      ["notes.txt", "text/plain", new TextEncoder().encode("plain text")],
      ["README.md", "text/markdown", new TextEncoder().encode("# Markdown")],
    ];
    for (const [name, mime, body] of spoofs) {
      await upload(name, mime, body);
      const item = (await list()).find((r) => r.name === name)!;
      const unsupported = await expect(await req(previewPath(item.id), "GET", undefined, a), 415);
      assert.equal(
        ((await unsupported.json()) as { code?: string }).code,
        "preview_unsupported",
        name,
      );
      const download = await expect(
        await req("/resources/" + item.id + "/content", "GET", undefined, a),
        200,
      );
      assert.equal(download.headers.get("Content-Disposition"), "attachment", name);
    }

    assert.equal(
      detectPreview({ name: "x.svg", contentType: "image/svg+xml" }, new Uint8Array()),
      null,
    );
    assert.equal(previewLimit("image"), IMAGE_PREVIEW_LIMIT);
    assert.equal(previewLimit("pdf"), PDF_PREVIEW_LIMIT);
    assert.equal(previewLimit("video"), null);
    assert.equal(previewLimit("audio"), null);

    // Preview limits are independent from downloads and checked before streaming.
    await env.DB.prepare("UPDATE dav_resources SET size=? WHERE id=?")
      .bind(IMAGE_PREVIEW_LIMIT + 1, photo.id)
      .run();
    const imageLimit = await expect(await req(previewPath(photo.id), "GET", undefined, a), 413);
    assert.equal(((await imageLimit.json()) as { code?: string }).code, "preview_limit");
    const limitedDownload = await expect(
      await req("/resources/" + photo.id + "/content", "GET", undefined, a),
      200,
    );
    assert.equal(limitedDownload.headers.get("Content-Disposition"), "attachment");
    await env.DB.prepare("UPDATE dav_resources SET size=? WHERE id=?")
      .bind(bytes.length, photo.id)
      .run();

    const pdf = uploaded["guide.pdf"]!;
    await env.DB.prepare("UPDATE dav_resources SET size=? WHERE id=?")
      .bind(PDF_PREVIEW_LIMIT + 1, pdf.id)
      .run();
    const pdfLimit = await expect(await req(previewPath(pdf.id), "GET", undefined, a), 413);
    assert.equal(((await pdfLimit.json()) as { code?: string }).code, "preview_limit");
    await env.DB.prepare("UPDATE dav_resources SET size=? WHERE id=?")
      .bind(samples.find((s) => s.name === "guide.pdf")!.bytes.length, pdf.id)
      .run();

    // Sessions, grants, revocation and missing files reuse existing authorization.
    await expect(await req(previewPath(photo.id), "GET"), 401);
    await expect(await req(previewPath(photo.id), "GET", undefined, b), 404);
    const grant = await json<{ grant: { id: string } }>(
      await req(
        "/admin/users/" + bob + "/grants",
        "POST",
        { resourceId: root.id, permission: "read" },
        admin,
      ),
      201,
    );
    const sharedItems = await list(b);
    assert.equal(sharedItems.find((item) => item.name === "photo.png")?.id, photo.id);
    const sharedPreview = await expect(await req(previewPath(photo.id), "GET", undefined, b), 200);
    assert.equal(sharedPreview.headers.get("Content-Disposition"), "inline");
    assert.equal(sharedPreview.headers.get("Content-Type"), "image/png");
    await expect(
      await req("/admin/users/" + bob + "/grants/" + grant.grant.id, "DELETE", undefined, admin),
      204,
    );
    await expect(await req(previewPath(photo.id), "GET", undefined, b), 404);

    // Version changes stop stale range/preview reads with 412; fresh ETags resume.
    const replacement = new Uint8Array([...bytes, 9]);
    await expect(
      await req("/resources/" + photo.id + "/content", "PUT", replacement, a, {
        "If-Match": photo.etag,
        "Content-Type": "image/png",
      }),
      204,
    );
    await expect(
      await req(previewPath(photo.id), "GET", undefined, a, { "If-Match": photo.etag }),
      412,
    );
    const fresh = (await list()).find((item) => item.name === "photo.png")!;
    assert.notEqual(fresh.etag, photo.etag);
    const refreshed = await expect(
      await req(previewPath(photo.id), "GET", undefined, a, {
        "If-Match": fresh.etag,
        Range: "bytes=4-8",
      }),
      206,
    );
    assert.deepEqual(new Uint8Array(await refreshed.arrayBuffer()), replacement.slice(4, 9));

    // Native media-style pinned requests bind ranges to one version without headers.
    const pinnedPath = (id: string, etag: string) =>
      previewPath(id) + "&etag=" + encodeURIComponent(etag);
    const pinnedRange = await expect(
      await req(pinnedPath(photo.id, fresh.etag), "GET", undefined, a, {
        Range: "bytes=0-3",
      }),
      206,
    );
    assert.equal(pinnedRange.headers.get("Content-Disposition"), "inline");
    assert.deepEqual(new Uint8Array(await pinnedRange.arrayBuffer()), replacement.slice(0, 4));
    await expect(
      await req(pinnedPath(photo.id, photo.etag), "GET", undefined, a, { Range: "bytes=0-3" }),
      412,
    );
    await expect(await req(previewPath(photo.id) + "&etag=", "GET", undefined, a), 400);

    // A stale ETag must return 412 before preview type validation when the
    // replacement changed a previously valid image into text.
    await upload("changed.png", "image/png", bytes);
    const changed = (await list()).find((item) => item.name === "changed.png")!;
    await expect(
      await req("/resources/" + changed.id + "/content", "PUT", "now plain text", a, {
        "If-Match": changed.etag,
        "Content-Type": "text/plain",
      }),
      204,
    );
    await expect(
      await req(previewPath(changed.id), "GET", undefined, a, { "If-Match": changed.etag }),
      412,
    );
    await expect(await req(pinnedPath(changed.id, changed.etag), "GET", undefined, a), 412);
    await expect(await req(previewPath(changed.id), "GET", undefined, a), 415);

    // WebDAV keeps attachment semantics even if a preview query string is appended.
    const credential = await json<{ credential: { secret: string } }>(
      await req(
        "/credentials",
        "POST",
        { scope: "/", label: "preview-test", permission: "read" },
        a,
      ),
      201,
    );
    const auth = "Basic " + btoa("alice:" + credential.credential.secret);
    for (const path of ["/dav/photo.png", "/dav/photo.png?preview=1"]) {
      const dav = await expect(
        await app.request(origin + path, { headers: { Authorization: auth } }, env),
        200,
      );
      assert.equal(dav.headers.get("Content-Disposition"), "attachment");
      assert.equal(dav.headers.get("Content-Type"), "image/png");
    }
  } finally {
    await dispose();
  }
});

it("preview validation and response body stay on one immutable file version during a concurrent replacement", async () => {
  const { env, dispose } = await createTestEnv();
  try {
    await applyMigrations(env.DB);
    const setup = await app.request(
      origin + "/api/v1/setup",
      {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password }),
      },
      env,
    );
    assert.equal(setup.status, 201, await setup.clone().text());
    const session = cookie(setup);
    const roots = await app.request(
      origin + "/api/v1/resources",
      { headers: { Origin: origin, Cookie: session } },
      env,
    );
    const root = ((await roots.json()) as { items: { id: string }[] }).items[0]!;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    const upload = await app.request(
      origin + "/api/v1/resources/upload?parentId=" + root.id + "&name=race.png",
      {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: session,
          "Content-Type": "image/png",
        },
        body: png,
      },
      env,
    );
    assert.equal(upload.status, 201, await upload.clone().text());
    const list = await app.request(
      origin + "/api/v1/resources?parentId=" + root.id,
      { headers: { Origin: origin, Cookie: session } },
      env,
    );
    const file = ((await list.json()) as { items: { id: string; etag: string }[] }).items[0]!;

    // Replace the file after DAV has loaded the resource snapshot but before
    // the preview head is read. The snapshot's immutable object key must still
    // supply both the validated header and the response body.
    let replaced = false;
    const files = new Proxy(env.FILES, {
      get(target, property, receiver) {
        if (property === "get") {
          return async (key: string, options?: R2GetOptions) => {
            if (
              !replaced &&
              options &&
              "range" in options &&
              options.range &&
              !(options.range instanceof Headers) &&
              "offset" in options.range &&
              "length" in options.range &&
              options.range.offset === 0 &&
              options.range.length === 512
            ) {
              replaced = true;
              const put = await app.request(
                origin + "/api/v1/resources/" + file.id + "/content",
                {
                  method: "PUT",
                  headers: {
                    Origin: origin,
                    Cookie: session,
                    "Content-Type": "text/plain",
                    "If-Match": file.etag,
                  },
                  body: "replacement text",
                },
                env,
              );
              assert.equal(put.status, 204, await put.clone().text());
            }
            return target.get(key, options);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const racingEnv = { ...env, FILES: files as R2Bucket };
    const response = await app.request(
      origin + "/api/v1/resources/" + file.id + "/content?preview=1",
      { headers: { Origin: origin, Cookie: session } },
      racingEnv,
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("Content-Type"), "image/png");
    assert.equal(response.headers.get("Content-Disposition"), "inline");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);
    assert.equal(replaced, true);

    // The next request resolves the replacement and safely rejects it.
    const next = await app.request(
      origin + "/api/v1/resources/" + file.id + "/content?preview=1",
      { headers: { Origin: origin, Cookie: session } },
      env,
    );
    assert.equal(next.status, 415);
    assert.equal(((await next.json()) as { code?: string }).code, "preview_unsupported");
  } finally {
    await dispose();
  }
});
