// Local stand-ins for Cloudflare D1 and Cloudinary, for development and tests only.
// They do not resize images, and they only check what this project relies on.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => db.prepare(sql).run(...args),
  });
  return { prepare: (sql) => statement(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

export const CLOUD = { name: "demo-cloud", key: "123456", secret: "fake-secret-for-local-testing" };

const sha1 = (text) => createHash("sha1").update(text);
const apiSignature = (params) =>
  sha1(Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&") + CLOUD.secret).digest("hex");

function dimensions(buffer) {
  if (buffer.subarray(1, 4).toString() === "PNG") return { format: "png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (buffer.subarray(0, 3).toString() === "GIF") return { format: "gif", width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return { format: "jpg", width: 0, height: 0 };
  if (buffer.subarray(8, 12).toString() === "WEBP") return { format: "webp", width: 0, height: 0 };
  return null;
}

export function fakeCloudinary() {
  const assets = new Map();
  const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
  const fail = (message, status = 400) => reply({ error: { message } }, status);

  function checkSigned(form) {
    const params = {};
    for (const [key, value] of form) if (!["file", "api_key", "signature"].includes(key)) params[key] = value;
    return form.get("api_key") === CLOUD.key && form.get("signature") === apiSignature(params);
  }

  async function handle(request) {
    const url = new URL(request.url);

    if (url.pathname.endsWith("/image/upload")) {
      const form = await request.formData();
      if (!checkSigned(form)) return fail("Invalid Signature", 401);
      const bytes = Buffer.from(await form.get("file").arrayBuffer());
      const info = dimensions(bytes);
      if (!info) return fail("Invalid image file");
      const publicId = form.get("public_id");
      const version = Math.floor(Date.now() / 1000);
      assets.set(publicId, { bytes, version, ...info });
      return reply({ public_id: publicId, version, signature: apiSignature({ public_id: publicId, version }), ...info, bytes: bytes.length });
    }

    if (url.pathname.endsWith("/image/destroy")) {
      const form = await request.formData();
      if (!checkSigned(form)) return fail("Invalid Signature", 401);
      return reply({ result: assets.delete(form.get("public_id")) ? "ok" : "not found" });
    }

    if (url.pathname.endsWith("/usage")) {
      const used = [...assets.values()].reduce((n, a) => n + a.bytes.length, 0);
      return reply({ plan: "Local test", credits: { usage: 0.1, limit: 25 }, storage: { usage: used }, bandwidth: { usage: used } });
    }

    // Delivery: /<cloud>/image/authenticated/s--SIG--/[transform/]v123/<public_id>.<format>
    const match = url.pathname.match(/^\/[\w-]+\/image\/authenticated\/s--([\w-]{8})--\/(?:([a-z]_[^/]+)\/)?v\d+\/(.+)$/);
    if (match) {
      const [, signature, transform, source] = match;
      const expected = sha1([transform, source].filter(Boolean).join("/") + CLOUD.secret).digest("base64url").slice(0, 8);
      if (signature !== expected) return fail("Bad delivery signature", 401);
      const asset = assets.get(source.replace(/\.\w+$/, ""));
      if (!asset) return fail("Not found", 404);
      return new Response(asset.bytes, { headers: { "Content-Type": `image/${asset.format === "jpg" ? "jpeg" : asset.format}` } });
    }
    return fail("Not found", 404);
  }

  return { assets, handle };
}
