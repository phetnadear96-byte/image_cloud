// Talks to the Worker API. Only the short-lived session token is kept in the browser.

const BASE = String(window.PHOTO_CLOUD_CONFIG?.API_URL || "").replace(/\/$/, "");
const KEY = "pc-session";

export const isConfigured = () => !!BASE && !BASE.includes("YOUR-SUBDOMAIN");

let session = null;
try { session = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
let media = { token: "", expiresAt: 0 };
let onSignedOut = () => {};

export const setSignedOutHandler = (fn) => { onSignedOut = fn; };
export const isSignedIn = () => !!session && session.expiresAt > Date.now();
export const setMediaToken = (token, expiresAt) => { media = { token, expiresAt }; };
export const mediaExpiresSoon = () => media.expiresAt - Date.now() < 15 * 60 * 1000;

export function signOut() {
  session = null;
  media = { token: "", expiresAt: 0 };
  localStorage.removeItem(KEY);
}

export async function request(path, { method = "GET", body } = {}) {
  const headers = {};
  if (session) headers.Authorization = `Bearer ${session.token}`;
  if (body) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body), cache: "no-store" });
  } catch {
    throw new Error("Cannot reach the server. Check your connection and the API_URL / ALLOWED_ORIGIN settings.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== "/api/login") { signOut(); onSignedOut(); }
    throw new Error(data.error || `Request failed (${res.status}).`);
  }
  return data;
}

export async function signIn(password) {
  session = null;
  session = await request("/api/login", { method: "POST", body: { password } });
  localStorage.setItem(KEY, JSON.stringify(session));
}

export const mediaUrl = (id, variant, download = false) =>
  `${BASE}/media/${id}/${variant}?t=${encodeURIComponent(media.token)}${download ? "&dl=1" : ""}`;

/** Upload straight to Cloudinary with a signature from the Worker, then record it. */
export async function uploadPhoto(file, albumId, onProgress) {
  const { uploadUrl, fields } = await request("/api/uploads/sign", { method: "POST", body: { filename: file.name, size: file.size } });

  const result = await new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append("file", file); // sent untouched, so the original is preserved
    const xhr = new XMLHttpRequest();
    xhr.open("POST", uploadUrl);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new Error("Network error during upload."));
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* handled below */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error?.message || `Cloudinary rejected the upload (${xhr.status}).`));
    };
    xhr.send(form);
  });

  const body = {
    public_id: result.public_id, version: result.version, signature: result.signature, format: result.format,
    bytes: result.bytes, width: result.width, height: result.height, filename: file.name, albumId,
  };
  // The file is already stored at this point, so retry the bookkeeping before giving up.
  for (let attempt = 1; ; attempt++) {
    try {
      return (await request("/api/photos", { method: "POST", body })).photo;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }
}
