/**
 * Photo Cloud API (Cloudflare Worker, no dependencies).
 *
 * Secrets:  ADMIN_PASSWORD, SESSION_SECRET, CLOUDINARY_API_SECRET
 * Vars:     CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, ALLOWED_ORIGIN,
 *           UPLOAD_FOLDER (optional), MAX_FILE_MB (optional)
 * Binding:  DB (D1)
 */

const SESSION_TTL = 7 * 24 * 3600;
const MEDIA_WINDOW = 3600;
const LOGIN_WINDOW = 15 * 60;
const LOGIN_MAX_ATTEMPTS = 5;
const MAX_BULK = 50;
const MAX_BULK_DELETE = 20; // each delete is one subrequest (free plan limit: 50)
const FORMATS = ["jpg", "jpeg", "png", "webp", "gif"];

const VARIANTS = {
  thumb: { transform: "c_fill,g_auto,w_480,h_480,q_auto", format: "jpg" },
  preview: { transform: "c_limit,w_2048,h_2048,q_auto", format: null },
  original: { transform: "", format: null },
};

const enc = new TextEncoder();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------- crypto helpers ---------- */

function base64url(buffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha1 = (text) => crypto.subtle.digest("SHA-1", enc.encode(text));

async function hmac(key, text) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(await crypto.subtle.sign("HMAC", k, enc.encode(text)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Cloudinary API signature: sorted "k=v" pairs joined by "&", then the secret, SHA-1 hex. */
export async function signParams(params, secret) {
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  return hex(await sha1(toSign + secret));
}

/* ---------- tokens ---------- */

// The password is part of the key, so changing it signs out every device.
const tokenKey = (env) => `${env.SESSION_SECRET}|${env.ADMIN_PASSWORD}`;

async function createToken(env, scope, exp) {
  const body = `${scope}.${exp}`;
  return `${body}.${await hmac(tokenKey(env), body)}`;
}

async function verifyToken(env, token, scope) {
  const [tokenScope, exp, signature] = String(token || "").split(".");
  if (tokenScope !== scope || !signature || !(Number(exp) > Date.now() / 1000)) return false;
  return safeEqual(signature, await hmac(tokenKey(env), `${tokenScope}.${exp}`));
}

// Rounded to the hour so image URLs stay stable and the browser cache works.
const mediaExpiry = () => (Math.floor(Date.now() / 1000 / MEDIA_WINDOW) + 3) * MEDIA_WINDOW;

/* ---------- http helpers ---------- */

function checkConfig(env) {
  const required = ["ADMIN_PASSWORD", "SESSION_SECRET", "CLOUDINARY_API_SECRET", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "ALLOWED_ORIGIN", "DB"];
  const missing = required.filter((name) => !env[name]);
  if (missing.length) throw new HttpError(500, `Server is not configured. Missing: ${missing.join(", ")}`);
  if (env.ADMIN_PASSWORD.length < 12) throw new HttpError(500, "ADMIN_PASSWORD must be at least 12 characters.");
  if (env.SESSION_SECRET.length < 32) throw new HttpError(500, "SESSION_SECRET must be at least 32 characters.");
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = String(env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim().replace(/\/$/, ""));
  if (!origin || !allowed.includes(origin)) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function readBody(request) {
  try {
    const body = await request.json();
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch { /* handled below */ }
  throw new HttpError(400, "Invalid JSON body.");
}

/* ---------- data helpers ---------- */

const toPhoto = (row) => ({
  id: row.id,
  filename: row.filename,
  format: row.format,
  bytes: row.bytes,
  width: row.width,
  height: row.height,
  albumId: row.album_id,
  favorite: !!row.favorite,
  description: row.description,
  tags: row.tags ? row.tags.split(",") : [],
  uploadedAt: row.uploaded_at,
});

const toAlbum = (row) => ({ id: row.id, name: row.name, parentId: row.parent_id, createdAt: row.created_at });

const cleanText = (value, max) => String(value ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);
const cleanFilename = (value) => cleanText(value, 200).replace(/[\\/\r\n\t]/g, "_") || "photo";
const cleanTags = (value) =>
  [...new Set((Array.isArray(value) ? value : []).map((t) => cleanText(t, 40).replace(/,/g, " ").toLowerCase()).filter(Boolean))].slice(0, 30).join(",");

async function requireAlbum(env, id) {
  if (id === null || id === undefined || id === "") return null;
  const row = await env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "Album not found.");
  return row;
}

function idList(value, max) {
  if (!Array.isArray(value) || !value.length || value.length > max || value.some((v) => typeof v !== "string")) {
    throw new HttpError(400, `Provide between 1 and ${max} photo ids.`);
  }
  return value;
}

const maxBytes = (env) => Math.round((Number(env.MAX_FILE_MB) || 10) * 1024 * 1024);

/* ---------- Cloudinary ---------- */

const cloudinaryApi = (env, path) => `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${path}`;

export async function deliveryUrl(env, photo, variant) {
  const { transform, format } = VARIANTS[variant];
  const source = `${photo.public_id}.${format || photo.format}`;
  const toSign = [transform, source].filter(Boolean).join("/");
  const signature = base64url(await sha1(toSign + env.CLOUDINARY_API_SECRET)).slice(0, 8);
  const parts = [`s--${signature}--`, transform, `v${photo.version}`, source].filter(Boolean);
  return `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/authenticated/${parts.join("/")}`;
}

async function destroyAsset(env, publicId) {
  const params = { invalidate: "true", public_id: publicId, timestamp: Math.floor(Date.now() / 1000), type: "authenticated" };
  const form = new URLSearchParams(params);
  form.set("api_key", env.CLOUDINARY_API_KEY);
  form.set("signature", await signParams(params, env.CLOUDINARY_API_SECRET));
  const res = await fetch(cloudinaryApi(env, "image/destroy"), { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  return res.ok && (data.result === "ok" || data.result === "not found");
}

/* ---------- route handlers ---------- */

async function login(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Math.floor(Date.now() / 1000);

  // Count the attempt first (atomically) so parallel guesses cannot slip past the limit.
  const row = await env.DB.prepare(
    `INSERT INTO login_attempts (ip, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(ip) DO UPDATE SET
       count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
     RETURNING count`
  ).bind(ip, now, now - LOGIN_WINDOW).first();
  if (row.count > LOGIN_MAX_ATTEMPTS) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");

  const { password } = await readBody(request);
  const given = await hmac(env.SESSION_SECRET, String(password ?? ""));
  const expected = await hmac(env.SESSION_SECRET, env.ADMIN_PASSWORD);
  if (!safeEqual(given, expected)) throw new HttpError(401, "Wrong password.");

  await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  const exp = now + SESSION_TTL;
  return json({ token: await createToken(env, "api", exp), expiresAt: exp * 1000 });
}

async function library(env) {
  const photos = await env.DB.prepare("SELECT * FROM photos ORDER BY uploaded_at DESC").all();
  const albums = await env.DB.prepare("SELECT * FROM albums ORDER BY name COLLATE NOCASE").all();
  const exp = mediaExpiry();
  return json({
    photos: photos.results.map(toPhoto),
    albums: albums.results.map(toAlbum),
    mediaToken: await createToken(env, "media", exp),
    mediaExpiresAt: exp * 1000,
    maxFileBytes: maxBytes(env),
  });
}

async function signUpload(request, env) {
  const { filename, size } = await readBody(request);
  const extension = String(filename || "").split(".").pop().toLowerCase();
  if (!FORMATS.includes(extension)) throw new HttpError(400, "Only JPG, PNG, WEBP and GIF files are allowed.");
  if (!(size > 0) || size > maxBytes(env)) throw new HttpError(400, `File must be smaller than ${Math.round(maxBytes(env) / 1048576)} MB.`);

  const folder = env.UPLOAD_FOLDER || "photo-cloud";
  const params = {
    allowed_formats: FORMATS.join(","),
    overwrite: "false",
    public_id: `${folder}/${crypto.randomUUID()}`,
    timestamp: Math.floor(Date.now() / 1000),
    type: "authenticated",
  };
  return json({
    uploadUrl: cloudinaryApi(env, "image/upload"),
    fields: { ...params, api_key: env.CLOUDINARY_API_KEY, signature: await signParams(params, env.CLOUDINARY_API_SECRET) },
  });
}

async function registerPhoto(request, env) {
  const body = await readBody(request);
  const { public_id: publicId, version, signature, format } = body;
  const folder = env.UPLOAD_FOLDER || "photo-cloud";

  // Cloudinary signs public_id + version in its upload response; this proves the upload happened.
  const expected = await signParams({ public_id: publicId, version }, env.CLOUDINARY_API_SECRET);
  if (typeof publicId !== "string" || !publicId.startsWith(`${folder}/`) || !safeEqual(String(signature), expected)) {
    throw new HttpError(400, "Upload could not be verified.");
  }
  if (!FORMATS.includes(format)) throw new HttpError(400, "Unsupported image format.");
  const album = body.albumId ? await env.DB.prepare("SELECT id FROM albums WHERE id = ?").bind(body.albumId).first() : null;

  // Safe to retry: the same upload is only recorded once.
  await env.DB.prepare(
    `INSERT INTO photos (id, public_id, version, format, filename, bytes, width, height, album_id, uploaded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(public_id) DO NOTHING`
  ).bind(
    crypto.randomUUID(), publicId, Number(version), format, cleanFilename(body.filename),
    Number(body.bytes) || 0, Number(body.width) || 0, Number(body.height) || 0, album?.id ?? null, Date.now()
  ).run();

  const row = await env.DB.prepare("SELECT * FROM photos WHERE public_id = ?").bind(publicId).first();
  return json({ photo: toPhoto(row) }, 201);
}

async function updatePhoto(request, env, id) {
  const body = await readBody(request);
  const sets = [];
  const values = [];
  const set = (column, value) => { sets.push(`${column} = ?`); values.push(value); };

  if ("filename" in body) set("filename", cleanFilename(body.filename));
  if ("description" in body) set("description", cleanText(body.description, 2000));
  if ("tags" in body) set("tags", cleanTags(body.tags));
  if ("favorite" in body) set("favorite", body.favorite ? 1 : 0);
  if ("albumId" in body) set("album_id", (await requireAlbum(env, body.albumId))?.id ?? null);
  if (!sets.length) throw new HttpError(400, "Nothing to update.");

  await env.DB.prepare(`UPDATE photos SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  const row = await env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "Photo not found.");
  return json({ photo: toPhoto(row) });
}

async function bulk(request, env) {
  const body = await readBody(request);
  const ids = idList(body.ids, body.action === "delete" ? MAX_BULK_DELETE : MAX_BULK);
  const marks = ids.map(() => "?").join(",");

  if (body.action === "move") {
    const album = await requireAlbum(env, body.albumId);
    await env.DB.prepare(`UPDATE photos SET album_id = ? WHERE id IN (${marks})`).bind(album?.id ?? null, ...ids).run();
    return json({ ok: true });
  }
  if (body.action === "favorite") {
    await env.DB.prepare(`UPDATE photos SET favorite = ? WHERE id IN (${marks})`).bind(body.value ? 1 : 0, ...ids).run();
    return json({ ok: true });
  }
  if (body.action === "delete") {
    const { results } = await env.DB.prepare(`SELECT id, public_id FROM photos WHERE id IN (${marks})`).bind(...ids).all();
    const outcomes = await Promise.all(results.map(async (photo) => {
      // Keep the record if Cloudinary fails, so the delete can be retried.
      const ok = await destroyAsset(env, photo.public_id).catch(() => false);
      if (ok) await env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(photo.id).run();
      return { id: photo.id, ok };
    }));
    return json({
      deleted: outcomes.filter((o) => o.ok).map((o) => o.id),
      failed: outcomes.filter((o) => !o.ok).map((o) => o.id),
    });
  }
  throw new HttpError(400, "Unknown action.");
}

// Folders are top-level albums that contain albums (one level of nesting).
async function resolveParent(env, parentId, selfId) {
  const parent = await requireAlbum(env, parentId);
  if (!parent) return null;
  if (parent.id === selfId || parent.parent_id) throw new HttpError(400, "Albums can only be nested one level deep.");
  if (selfId && (await env.DB.prepare("SELECT 1 FROM albums WHERE parent_id = ?").bind(selfId).first())) {
    throw new HttpError(400, "This folder has albums inside it, so it cannot be moved into another folder.");
  }
  return parent.id;
}

async function createAlbum(request, env) {
  const body = await readBody(request);
  const name = cleanText(body.name, 80);
  if (!name) throw new HttpError(400, "Album name is required.");
  const row = { id: crypto.randomUUID(), name, parent_id: await resolveParent(env, body.parentId), created_at: Date.now() };
  await env.DB.prepare("INSERT INTO albums (id, name, parent_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(row.id, row.name, row.parent_id, row.created_at).run();
  return json({ album: toAlbum(row) }, 201);
}

async function updateAlbum(request, env, id) {
  const body = await readBody(request);
  const row = await requireAlbum(env, id);
  const name = "name" in body ? cleanText(body.name, 80) : row.name;
  if (!name) throw new HttpError(400, "Album name is required.");
  const parentId = "parentId" in body ? await resolveParent(env, body.parentId, id) : row.parent_id;
  await env.DB.prepare("UPDATE albums SET name = ?, parent_id = ? WHERE id = ?").bind(name, parentId, id).run();
  return json({ album: toAlbum({ ...row, name, parent_id: parentId }) });
}

async function deleteAlbum(env, id) {
  // Photos are never deleted with an album; they become unfiled.
  await env.DB.batch([
    env.DB.prepare("UPDATE photos SET album_id = NULL WHERE album_id = ?").bind(id),
    env.DB.prepare("UPDATE albums SET parent_id = NULL WHERE parent_id = ?").bind(id),
    env.DB.prepare("DELETE FROM albums WHERE id = ?").bind(id),
  ]);
  return json({ ok: true });
}

async function usage(env) {
  const res = await fetch(cloudinaryApi(env, "usage"), {
    headers: { Authorization: `Basic ${btoa(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`)}` },
  });
  if (!res.ok) throw new HttpError(502, "Could not read Cloudinary usage.");
  const data = await res.json();
  return json({ plan: data.plan, credits: data.credits, storage: data.storage, bandwidth: data.bandwidth });
}

/** Streams a private image. The Cloudinary URL never reaches the browser. */
async function media(url, env, id, variant) {
  if (!(await verifyToken(env, url.searchParams.get("t"), "media"))) throw new HttpError(401, "Link expired. Reload the page.");
  const photo = await env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first();
  if (!photo) throw new HttpError(404, "Photo not found.");

  const upstream = await fetch(await deliveryUrl(env, photo, variant));
  if (!upstream.ok) throw new HttpError(502, "Cloudinary could not deliver this image.");

  const headers = {
    "Content-Type": upstream.headers.get("Content-Type") || "application/octet-stream",
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  const length = upstream.headers.get("Content-Length");
  if (length) headers["Content-Length"] = length;
  if (url.searchParams.get("dl") === "1") {
    const ascii = photo.filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const utf8 = encodeURIComponent(photo.filename).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    headers["Content-Disposition"] = `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
  }
  return new Response(upstream.body, { headers });
}

// Public status check. Reports only true/false, never names or values.
async function health(env) {
  let configured = true;
  try { checkConfig(env); } catch { configured = false; }
  let database = false;
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('albums', 'photos', 'login_attempts')"
    ).first();
    database = row.n === 3;
  } catch { /* reported as false */ }
  const ok = configured && database;
  return json({ status: ok ? "ok" : "error", configured, database }, ok ? 200 : 503);
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;
  let match;

  if (method === "GET" && pathname === "/health") return health(env);

  checkConfig(env);

  if (method === "GET" && (match = pathname.match(/^\/media\/([\w-]+)\/(thumb|preview|original)$/))) {
    return media(url, env, match[1], match[2]);
  }
  if (method === "POST" && pathname === "/api/login") return login(request, env);

  // Everything below requires a valid session.
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!(await verifyToken(env, token, "api"))) throw new HttpError(401, "Please sign in.");

  if (method === "GET" && pathname === "/api/library") return library(env);
  if (method === "GET" && pathname === "/api/usage") return usage(env);
  if (method === "POST" && pathname === "/api/uploads/sign") return signUpload(request, env);
  if (method === "POST" && pathname === "/api/photos") return registerPhoto(request, env);
  if (method === "POST" && pathname === "/api/photos/bulk") return bulk(request, env);
  if (method === "PATCH" && (match = pathname.match(/^\/api\/photos\/([\w-]+)$/))) return updatePhoto(request, env, match[1]);
  if (method === "POST" && pathname === "/api/albums") return createAlbum(request, env);
  if ((match = pathname.match(/^\/api\/albums\/([\w-]+)$/))) {
    if (method === "PATCH") return updateAlbum(request, env, match[1]);
    if (method === "DELETE") return deleteAlbum(env, match[1]);
  }
  throw new HttpError(404, "Not found.");
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    let response;
    try {
      response = await route(request, env);
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      response = json({ error: error instanceof HttpError ? error.message : "Something went wrong on the server." }, error.status || 500);
    }
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  },
};
