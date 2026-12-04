// Run with:  node --test tests/*.test.mjs
import { test, before } from "node:test";
import assert from "node:assert/strict";
import worker, { signParams, deliveryUrl } from "../worker/src/index.js";
import { fakeD1, fakeCloudinary, CLOUD } from "../tools/fake-services.mjs";
import { ZipBuilder, uniqueName, crc32 } from "../docs/js/zip.js";

const ORIGIN = "https://example.github.io";
const cloudinary = fakeCloudinary();
const env = {
  DB: fakeD1(), ADMIN_PASSWORD: "correct horse battery", SESSION_SECRET: "x".repeat(40),
  CLOUDINARY_CLOUD_NAME: CLOUD.name, CLOUDINARY_API_KEY: CLOUD.key, CLOUDINARY_API_SECRET: CLOUD.secret,
  ALLOWED_ORIGIN: ORIGIN,
};
globalThis.fetch = (input, init) => cloudinary.handle(new Request(input, init));

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpJkwAAAABJRU5ErkJggg==", "base64");

let token;
async function call(path, { method = "GET", body, auth = token, headers = {} } = {}) {
  const res = await worker.fetch(new Request(`https://api.test${path}`, {
    method, body: body && JSON.stringify(body), headers: { ...(auth && { Authorization: `Bearer ${auth}` }), Origin: ORIGIN, ...headers },
  }), env);
  const type = res.headers.get("Content-Type") || "";
  return { status: res.status, headers: res.headers, data: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

async function upload(filename, albumId = null) {
  const sign = await call("/api/uploads/sign", { method: "POST", body: { filename, size: PNG.length } });
  assert.equal(sign.status, 200);
  const form = new FormData();
  for (const [k, v] of Object.entries(sign.data.fields)) form.append(k, v);
  form.append("file", new Blob([PNG]), filename);
  const result = await (await fetch(sign.data.uploadUrl, { method: "POST", body: form })).json();
  const saved = await call("/api/photos", { method: "POST", body: { ...result, filename, albumId } });
  assert.equal(saved.status, 201);
  return { photo: saved.data.photo, result };
}

before(async () => {
  token = (await call("/api/login", { method: "POST", body: { password: env.ADMIN_PASSWORD }, auth: null })).data.token;
});

test("signature matches Cloudinary's documented example", async () => {
  assert.equal(await signParams({ timestamp: 1315060510, public_id: "sample_image" }, "abcd"), "b4ad47fb4e25c7bf5f92a20089f9db59bc302313");
});

test("everything private requires a valid session", async () => {
  for (const path of ["/api/library", "/api/usage"]) {
    assert.equal((await call(path, { auth: null })).status, 401);
    assert.equal((await call(path, { auth: `${token}x` })).status, 401);
  }
  assert.equal((await call("/api/uploads/sign", { method: "POST", body: {}, auth: null })).status, 401);
});

test("media needs a media token; a session token is not enough", async () => {
  const { photo } = await upload("private.png");
  const library = (await call("/api/library")).data;
  assert.equal((await call(`/media/${photo.id}/original`, { auth: null })).status, 401);
  assert.equal((await call(`/media/${photo.id}/original?t=${token}`, { auth: null })).status, 401);
  assert.equal((await call("/api/library", { auth: library.mediaToken })).status, 401);
  assert.ok(!JSON.stringify(library).includes("res.cloudinary.com"));
  assert.ok(!JSON.stringify(library).includes(CLOUD.secret));
});

test("upload, list and download the original byte for byte", async () => {
  const { photo, result } = await upload("Été 2026 (beach).png");
  const library = (await call("/api/library")).data;
  assert.ok(library.photos.some((p) => p.id === photo.id && p.width === 1 && p.bytes === PNG.length));
  for (const variant of ["thumb", "preview", "original"]) {
    assert.equal((await call(`/media/${photo.id}/${variant}?t=${library.mediaToken}`, { auth: null })).status, 200);
  }
  const download = await call(`/media/${photo.id}/original?t=${library.mediaToken}&dl=1`, { auth: null });
  assert.deepEqual(download.data, PNG);
  assert.match(download.headers.get("Content-Disposition"), /filename\*=UTF-8''%C3%89t%C3%A9%202026%20%28beach%29\.png/);
  // Retrying the bookkeeping call does not duplicate the photo.
  await call("/api/photos", { method: "POST", body: { ...result, filename: "again.png" } });
  assert.equal((await call("/api/library")).data.photos.length, library.photos.length);
});

test("original delivery URL has no transformation", async () => {
  const url = await deliveryUrl(env, { public_id: "photo-cloud/a", version: 5, format: "png" }, "original");
  assert.match(url, /authenticated\/s--[\w-]{8}--\/v5\/photo-cloud\/a\.png$/);
});

test("rejects forged uploads, bad types and oversized files", async () => {
  const forged = { public_id: "photo-cloud/forged", version: 1, signature: "0".repeat(40), format: "png" };
  assert.equal((await call("/api/photos", { method: "POST", body: forged })).status, 400);
  assert.equal((await call("/api/uploads/sign", { method: "POST", body: { filename: "a.svg", size: 10 } })).status, 400);
  assert.equal((await call("/api/uploads/sign", { method: "POST", body: { filename: "a.png", size: 11 * 1048576 } })).status, 400);
});

test("albums, folders, metadata, favorites and bulk move", async () => {
  const folder = (await call("/api/albums", { method: "POST", body: { name: "Trips" } })).data.album;
  const album = (await call("/api/albums", { method: "POST", body: { name: "Japan", parentId: folder.id } })).data.album;
  assert.equal((await call("/api/albums", { method: "POST", body: { name: "Too deep", parentId: album.id } })).status, 400);
  assert.equal((await call(`/api/albums/${album.id}`, { method: "PATCH", body: { name: "Kyoto" } })).data.album.name, "Kyoto");

  const { photo } = await upload("a.png", album.id);
  assert.equal(photo.albumId, album.id);
  const edited = (await call(`/api/photos/${photo.id}`, { method: "PATCH", body: { description: "Temple", tags: ["Japan", "japan", "travel"], favorite: true } })).data.photo;
  assert.deepEqual([edited.description, edited.tags, edited.favorite], ["Temple", ["japan", "travel"], true]);

  await call("/api/photos/bulk", { method: "POST", body: { action: "move", ids: [photo.id], albumId: folder.id } });
  await call("/api/photos/bulk", { method: "POST", body: { action: "favorite", ids: [photo.id], value: false } });
  let current = (await call("/api/library")).data.photos.find((p) => p.id === photo.id);
  assert.deepEqual([current.albumId, current.favorite], [folder.id, false]);

  await call(`/api/albums/${folder.id}`, { method: "DELETE" });
  const library = (await call("/api/library")).data;
  current = library.photos.find((p) => p.id === photo.id);
  assert.equal(current.albumId, null); // photo kept
  assert.equal(library.albums.find((a) => a.id === album.id).parentId, null);
});

test("delete removes the Cloudinary asset and the record; failures are kept", async () => {
  const a = (await upload("del-a.png")).photo;
  const b = (await upload("del-b.png")).photo;
  const before = cloudinary.assets.size;
  const res = await call("/api/photos/bulk", { method: "POST", body: { action: "delete", ids: [a.id, b.id] } });
  assert.equal(res.data.deleted.length, 2);
  assert.equal(cloudinary.assets.size, before - 2);

  const c = (await upload("del-c.png")).photo;
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 500 });
  const failed = await call("/api/photos/bulk", { method: "POST", body: { action: "delete", ids: [c.id] } });
  globalThis.fetch = real;
  assert.deepEqual(failed.data.failed, [c.id]);
  assert.ok((await call("/api/library")).data.photos.some((p) => p.id === c.id));
});

test("login is rate limited per address and CORS is restricted", async () => {
  const headers = { "CF-Connecting-IP": "203.0.113.9" };
  const attempt = (password) => call("/api/login", { method: "POST", body: { password }, auth: null, headers });
  for (let i = 0; i < 5; i++) assert.equal((await attempt("nope")).status, 401);
  assert.equal((await attempt(env.ADMIN_PASSWORD)).status, 429);
  assert.equal((await call("/api/library")).headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal((await call("/api/library", { headers: { Origin: "https://evil.test" } })).headers.get("Access-Control-Allow-Origin"), null);
});

test("health check reports status without signing in or leaking details", async () => {
  const ok = await call("/health", { auth: null });
  assert.deepEqual([ok.status, ok.data], [200, { status: "ok", configured: true, database: true }]);
  const old = env.ADMIN_PASSWORD;
  env.ADMIN_PASSWORD = "short";
  const bad = await call("/health", { auth: null });
  env.ADMIN_PASSWORD = old;
  assert.deepEqual([bad.status, bad.data], [503, { status: "error", configured: false, database: true }]);
});

test("OPTIONS preflight is answered for the allowed site", async () => {
  const res = await call("/api/library", { method: "OPTIONS", auth: null });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /Authorization/);
});

test("changing the password signs out existing sessions", async () => {
  const old = env.ADMIN_PASSWORD;
  env.ADMIN_PASSWORD = "a brand new password";
  assert.equal((await call("/api/library")).status, 401);
  env.ADMIN_PASSWORD = old;
});

test("ZIP archive is well formed and keeps names", async () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const used = new Set();
  assert.deepEqual(["a.png", "A.png", "../x.png"].map((n) => uniqueName(n, used)), ["a.png", "A (2).png", "__x.png"]);
  const zip = new ZipBuilder();
  await zip.add("one.png", new Blob([PNG]));
  await zip.add("dos é.png", new Blob([PNG]));
  const bytes = Buffer.from(await zip.finish().arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), 2);
  assert.equal(bytes.readUInt32LE(bytes.readUInt32LE(end + 16)), 0x02014b50);
});
