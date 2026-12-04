import * as api from "./api.js";
import * as viewer from "./viewer.js";
import { uploadFiles, downloadOne, downloadZip, isBusy } from "./transfers.js";
import { $, el, icon, applyIcons, toast, ask, formatBytes, plural } from "./ui.js";

const PAGE = 60;
const state = { photos: [], albums: [], maxBytes: 10 * 1024 * 1024, loaded: false };
const selected = new Set();
let view = { name: "photos", albumId: null };
let visible = [];
let rendered = 0;
let lastPicked = null;

const grid = $("#grid");
const albumById = (id) => state.albums.find((a) => a.id === id);
const childrenOf = (id) => state.albums.filter((a) => a.parentId === id);

function albumLabel(album) {
  const parent = album.parentId && albumById(album.parentId);
  return parent ? `${parent.name} / ${album.name}` : album.name;
}
const albumOptions = (none = "No album") => [["", none], ...state.albums.map((a) => [a.id, albumLabel(a)]).sort((a, b) => a[1].localeCompare(b[1]))];

/** Photos in an album; a folder also includes the photos of its albums. */
function inAlbum(albumId) {
  const ids = new Set([albumId, ...childrenOf(albumId).map((a) => a.id)]);
  return state.photos.filter((p) => ids.has(p.albumId));
}

/* ---------- loading ---------- */

async function load({ quiet = false } = {}) {
  if (!quiet) { $("#loading").hidden = false; $("#empty").hidden = true; }
  try {
    const data = await api.request("/api/library");
    Object.assign(state, { photos: data.photos, albums: data.albums, maxBytes: data.maxFileBytes, loaded: true });
    api.setMediaToken(data.mediaToken, data.mediaExpiresAt);
    render();
  } catch (error) {
    toast(error.message, "error");
    if (!state.loaded && api.isSignedIn()) showEmpty("Could not load your library", error.message, "Try again", () => load());
  } finally {
    $("#loading").hidden = true;
  }
}

/** Run an API change; show errors; resync if it fails part-way. */
async function attempt(fn) {
  try {
    await fn();
    return true;
  } catch (error) {
    toast(error.message, "error");
    if (api.isSignedIn()) load({ quiet: true });
    return false;
  }
}

/* ---------- rendering ---------- */

function readRoute() {
  const [, name, id] = location.hash.split("/");
  if (name === "album" && id) return { name, albumId: id };
  return { name: ["favorites", "dashboard"].includes(name) ? name : "photos", albumId: null };
}

function currentPhotos() {
  let photos = state.photos;
  if (view.name === "favorites") photos = photos.filter((p) => p.favorite);
  if (view.name === "album") photos = inAlbum(view.albumId);
  const query = $("#search").value.trim().toLowerCase();
  if (query) photos = photos.filter((p) => p.filename.toLowerCase().includes(query) || p.tags.some((t) => t.includes(query)));
  const sorters = {
    newest: (a, b) => b.uploadedAt - a.uploadedAt,
    oldest: (a, b) => a.uploadedAt - b.uploadedAt,
    name: (a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }),
  };
  return [...photos].sort(sorters[$("#sort").value]);
}

function renderNav() {
  const link = (album, child) => el("a", { href: `#/album/${album.id}`, class: child ? "child" : "" },
    icon(childrenOf(album.id).length ? "folder" : "album"), el("span", {}, album.name), el("small", {}, String(inAlbum(album.id).length)));
  const links = childrenOf(null).flatMap((a) => [link(a, false), ...childrenOf(a.id).map((c) => link(c, true))]);
  $("#album-nav").replaceChildren(...(links.length ? links : [el("p", { class: "muted" }, "No albums yet")]));
  const hash = view.albumId ? `#/album/${view.albumId}` : `#/${view.name}`;
  for (const a of document.querySelectorAll(".sidebar nav a")) a.classList.toggle("active", a.getAttribute("href") === hash);
}

function tile(photo) {
  const picked = selected.has(photo.id);
  const image = el("img", { loading: "lazy", decoding: "async", alt: photo.description || photo.filename });
  image.src = api.mediaUrl(photo.id, "thumb");
  const node = el("div", { class: `tile ${picked ? "selected" : ""}` },
    el("button", { type: "button", class: "open", "aria-label": `Open ${photo.filename}` }, image),
    el("button", { type: "button", class: "pick", "aria-label": `Select ${photo.filename}`, "aria-pressed": String(picked) }, icon("check")),
    el("button", { type: "button", class: `fav ${photo.favorite ? "on" : ""}`, "aria-label": "Favorite", "aria-pressed": String(photo.favorite) }, icon("heart")),
    el("span", { class: "caption" }, photo.filename));
  node.dataset.id = photo.id;
  return node;
}

function renderMore() {
  const next = visible.slice(rendered, rendered + PAGE);
  rendered += next.length;
  grid.append(...next.map(tile));
}

function showEmpty(title, message, action, onAction) {
  const box = $("#empty");
  box.replaceChildren(icon("image"), el("h3", {}, title), el("p", {}, message),
    ...(action ? [el("button", { class: "btn primary", onclick: onAction }, action)] : []));
  box.hidden = false;
}

function render() {
  if (!state.loaded) return;
  view = readRoute();
  const album = view.albumId && albumById(view.albumId);
  if (view.name === "album" && !album) return void (location.hash = "#/photos");

  const isDashboard = view.name === "dashboard";
  $("#dashboard").hidden = !isDashboard;
  $("#toolbar").hidden = isDashboard;
  $("#search").disabled = isDashboard;
  $("#album-actions").hidden = !album;
  $("#view-title").textContent = album ? albumLabel(album) : { photos: "Photos", favorites: "Favorites", dashboard: "Storage" }[view.name];

  const existing = new Set(state.photos.map((p) => p.id));
  for (const id of selected) if (!existing.has(id)) selected.delete(id);

  renderNav();
  visible = isDashboard ? [] : currentPhotos();

  // Keep the scroll position when re-rendering after an edit.
  const keep = Math.max(PAGE, rendered);
  grid.replaceChildren();
  rendered = 0;
  while (rendered < Math.min(keep, visible.length)) renderMore();

  $("#view-subtitle").textContent = isDashboard ? "" : `${plural(visible.length, "photo")} · ${formatBytes(visible.reduce((n, p) => n + p.bytes, 0))}`;
  $("#download-all").disabled = !visible.length;
  $("#empty").hidden = true;
  if (isDashboard) renderDashboard();
  else if (!visible.length) {
    if ($("#search").value.trim()) showEmpty("No matches", "Try a different filename or tag.");
    else if (view.name === "favorites") showEmpty("No favorites yet", "Tap the heart on a photo to keep it here.");
    else showEmpty(album ? "This album is empty" : "Your library is empty", "Drag photos anywhere on this page, or use the button.", "Upload photos", () => $("#file-input").click());
  }
  renderSelection();
}

function renderSelection() {
  $("#selection-bar").hidden = !selected.size;
  $("#selection-count").textContent = `${selected.size} selected`;
  grid.classList.toggle("selecting", selected.size > 0);
  for (const node of grid.children) {
    const picked = selected.has(node.dataset.id);
    node.classList.toggle("selected", picked);
    $(".pick", node).setAttribute("aria-pressed", String(picked));
  }
}

let usageCache = null;
function renderDashboard() {
  const total = state.photos.reduce((n, p) => n + p.bytes, 0);
  const stat = (label, value) => el("div", { class: "card" }, el("span", { class: "muted" }, label), el("strong", {}, value));
  const byType = {};
  for (const p of state.photos) byType[p.format] = (byType[p.format] || 0) + p.bytes;
  const meter = (label, fraction) => {
    const bar = el("i");
    bar.style.width = `${Math.min(100, Math.max(0, fraction * 100))}%`;
    return el("div", {}, el("span", {}, label), el("div", { class: "meter" }, bar));
  };

  const usage = el("div", { class: "card panel" }, el("h3", {}, "Cloudinary account usage"), el("p", { class: "muted" }, "Loading…"));
  const recent = state.photos.slice(0, 12);
  const recentGrid = el("div", { class: "grid" }, ...recent.map((p) => {
    const image = el("img", { loading: "lazy", alt: p.filename, src: api.mediaUrl(p.id, "thumb") });
    return el("div", { class: "tile" }, el("button", { type: "button", class: "open", "aria-label": `Open ${p.filename}`, onclick: () => viewer.open(recent, p.id) }, image));
  }));

  $("#dashboard").replaceChildren(
    el("div", { class: "stats" },
      stat("Photos", String(state.photos.length)),
      stat("Storage used by originals", formatBytes(total)),
      stat("Albums & folders", String(state.albums.length)),
      stat("Favorites", String(state.photos.filter((p) => p.favorite).length))),
    el("div", { class: "card panel" }, el("h3", {}, "Storage by file type"),
      ...(total ? Object.entries(byType).map(([type, bytes]) => meter(`${type.toUpperCase()} · ${formatBytes(bytes)}`, bytes / total))
        : [el("p", { class: "muted" }, "Nothing stored yet.")])),
    usage,
    el("h3", {}, "Recently uploaded"),
    recent.length ? recentGrid : el("p", { class: "muted" }, "No uploads yet."));

  const fill = (data) => {
    const rows = [];
    if (data.credits?.limit) rows.push(meter(`Monthly credits: ${data.credits.usage} of ${data.credits.limit}`, data.credits.usage / data.credits.limit));
    if (data.storage) rows.push(el("p", {}, `Stored on Cloudinary (including thumbnails): ${formatBytes(data.storage.usage)}`));
    if (data.bandwidth) rows.push(el("p", {}, `Bandwidth, last 30 days: ${formatBytes(data.bandwidth.usage)}`));
    usage.replaceChildren(el("h3", {}, `Cloudinary account usage${data.plan ? ` (${data.plan} plan)` : ""}`), ...rows);
  };
  if (usageCache && Date.now() - usageCache.at < 5 * 60_000) return fill(usageCache.data);
  api.request("/api/usage")
    .then((data) => { usageCache = { at: Date.now(), data }; fill(data); })
    .catch((error) => usage.replaceChildren(el("h3", {}, "Cloudinary account usage"), el("p", { class: "error" }, error.message)));
}

/* ---------- actions ---------- */

async function updatePhoto(photo, changes) {
  return attempt(async () => {
    const data = await api.request(`/api/photos/${photo.id}`, { method: "PATCH", body: changes });
    Object.assign(photo, data.photo);
    render();
  });
}

async function bulk(ids, body) {
  for (let i = 0; i < ids.length; i += 50) {
    await api.request("/api/photos/bulk", { method: "POST", body: { ...body, ids: ids.slice(i, i + 50) } });
  }
}

async function deletePhotos(ids) {
  const name = ids.length === 1 ? `“${state.photos.find((p) => p.id === ids[0])?.filename}”` : plural(ids.length, "photo");
  const confirmed = await ask({ title: `Delete ${name}?`, message: "This permanently removes the original from cloud storage. It cannot be undone.", ok: "Delete", danger: true });
  if (!confirmed) return false;
  let failed = 0;
  const ok = await attempt(async () => {
    for (let i = 0; i < ids.length; i += 20) {
      const data = await api.request("/api/photos/bulk", { method: "POST", body: { action: "delete", ids: ids.slice(i, i + 20) } });
      const gone = new Set(data.deleted);
      state.photos = state.photos.filter((p) => !gone.has(p.id));
      failed += data.failed.length;
    }
  });
  usageCache = null;
  render();
  if (!ok) return false;
  if (failed) { toast(`${plural(failed, "photo")} could not be deleted. Try again.`, "error"); return false; }
  toast(`${plural(ids.length, "photo")} deleted.`);
  return true;
}

const selectionActions = {
  clear: () => { selected.clear(); renderSelection(); },
  all: () => { for (const p of visible) selected.add(p.id); renderSelection(); },
  download: () => downloadZip(state.photos.filter((p) => selected.has(p.id)), "selected-photos"),
  delete: () => deletePhotos([...selected]),
  favorite: () => attempt(async () => {
    const photos = state.photos.filter((p) => selected.has(p.id));
    const value = !photos.every((p) => p.favorite); // un-favorite when all already are
    await bulk(photos.map((p) => p.id), { action: "favorite", value });
    for (const p of photos) p.favorite = value;
    render();
  }),
  move: async () => {
    const ids = [...selected];
    const result = await ask({ title: `Move ${plural(ids.length, "photo")}`, fields: [{ name: "albumId", label: "Destination", options: albumOptions("No album (remove from album)") }], ok: "Move" });
    if (!result) return;
    await attempt(async () => {
      const albumId = result.albumId || null;
      await bulk(ids, { action: "move", albumId });
      for (const p of state.photos) if (selected.has(p.id)) p.albumId = albumId;
      selected.clear();
      render();
      toast("Moved.");
    });
  },
};

function folderField(value, excludeId) {
  const tops = childrenOf(null).filter((a) => a.id !== excludeId).map((a) => [a.id, a.name]);
  return { name: "parentId", label: "Inside folder (optional)", value, options: [["", "None (top level)"], ...tops] };
}

async function newAlbum() {
  const inside = view.albumId && !albumById(view.albumId)?.parentId ? view.albumId : "";
  const result = await ask({ title: "New album or folder", message: "A folder is simply an album that has other albums inside it.", fields: [{ name: "name", label: "Name" }, folderField(inside)], ok: "Create" });
  if (!result?.name.trim()) return;
  await attempt(async () => {
    const { album } = await api.request("/api/albums", { method: "POST", body: { name: result.name, parentId: result.parentId || null } });
    state.albums.push(album);
    state.albums.sort((a, b) => a.name.localeCompare(b.name));
    location.hash = `#/album/${album.id}`;
    render();
  });
}

async function renameAlbum() {
  const album = albumById(view.albumId);
  const fields = [{ name: "name", label: "Name", value: album.name }];
  if (!childrenOf(album.id).length) fields.push(folderField(album.parentId ?? "", album.id));
  const result = await ask({ title: "Rename / move album", fields });
  if (!result?.name.trim()) return;
  await attempt(async () => {
    const body = { name: result.name };
    if ("parentId" in result) body.parentId = result.parentId || null;
    Object.assign(album, (await api.request(`/api/albums/${album.id}`, { method: "PATCH", body })).album);
    render();
  });
}

async function deleteAlbum() {
  const album = albumById(view.albumId);
  const confirmed = await ask({ title: `Delete album “${album.name}”?`, message: "Your photos are kept. They are only removed from this album.", ok: "Delete album", danger: true });
  if (!confirmed) return;
  await attempt(async () => {
    await api.request(`/api/albums/${album.id}`, { method: "DELETE" });
    location.hash = "#/photos";
    await load({ quiet: true });
  });
}

function upload(files) {
  if (!state.loaded) return toast("Wait for your library to finish loading.", "error");
  uploadFiles(files, {
    albumId: view.albumId,
    maxBytes: state.maxBytes,
    onUploaded: (photo) => {
      if (!state.photos.some((p) => p.id === photo.id)) state.photos.unshift(photo);
      usageCache = null;
      render();
    },
  });
}

/* ---------- session ---------- */

function showLogin(message = "") {
  viewer.close();
  if ($("#dialog").open) $("#dialog").close();
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-error").textContent = message;
  Object.assign(state, { photos: [], albums: [], loaded: false });
  selected.clear();
  grid.replaceChildren();
  $("#dashboard").replaceChildren();
  $("#transfers").hidden = true;
  usageCache = null;
  $("#password").focus();
}

function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  load();
}

/* ---------- events ---------- */

function bind() {
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = e.submitter;
    button.disabled = true;
    $("#login-error").textContent = "";
    try {
      await api.signIn($("#password").value);
      $("#password").value = "";
      showApp();
    } catch (error) {
      $("#login-error").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $("#logout").onclick = () => { api.signOut(); showLogin(); };

  window.addEventListener("hashchange", () => {
    selected.clear();
    rendered = 0;
    $("#app").classList.remove("menu-open");
    render();
    window.scrollTo(0, 0);
  });
  $("#menu").onclick = () => $("#app").classList.toggle("menu-open");
  $("#scrim").onclick = () => $("#app").classList.remove("menu-open");
  $("#sidebar").addEventListener("click", (e) => { if (e.target.closest("a")) $("#app").classList.remove("menu-open"); });

  $("#theme").onclick = () => {
    const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("pc-theme", theme);
  };
  $("#search").addEventListener("input", () => { rendered = 0; render(); });
  $("#sort").addEventListener("change", () => { rendered = 0; render(); });
  $("#download-all").onclick = () => {
    const album = view.albumId && albumById(view.albumId);
    downloadZip(visible, album ? album.name : view.name === "favorites" ? "favorites" : "photo-cloud");
  };
  $("#new-album").onclick = newAlbum;
  $("#rename-album").onclick = renameAlbum;
  $("#delete-album").onclick = deleteAlbum;

  $("#selection-bar").addEventListener("click", (e) => {
    const button = e.target.closest("[data-action]");
    if (button) selectionActions[button.dataset.action]();
  });

  grid.addEventListener("click", (e) => {
    const node = e.target.closest(".tile");
    if (!node) return;
    const photo = state.photos.find((p) => p.id === node.dataset.id);
    if (e.target.closest(".fav")) return updatePhoto(photo, { favorite: !photo.favorite });
    const picking = e.target.closest(".pick") || selected.size || e.ctrlKey || e.metaKey;
    if (!picking) return viewer.open(visible, photo.id);

    const from = visible.findIndex((p) => p.id === lastPicked);
    if (e.shiftKey && from >= 0) {
      const to = visible.indexOf(photo);
      for (const p of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(p.id);
    } else if (!selected.delete(photo.id)) selected.add(photo.id);
    lastPicked = photo.id;
    renderSelection();
  });

  new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting && rendered < visible.length) { renderMore(); renderSelection(); }
  }, { rootMargin: "600px" }).observe($("#sentinel"));

  $("#upload-btn").onclick = () => $("#file-input").click();
  $("#file-input").addEventListener("change", (e) => { upload([...e.target.files]); e.target.value = ""; });
  $("#transfers-close").onclick = () => { $("#transfers").hidden = true; };

  const overlay = $("#drop-overlay");
  const hasFiles = (e) => e.dataTransfer?.types.includes("Files") && !$("#app").hidden;
  let depth = 0;
  window.addEventListener("dragenter", (e) => { if (hasFiles(e)) { depth++; overlay.hidden = false; } });
  window.addEventListener("dragleave", (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; overlay.hidden = true; } });
  window.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); });
  window.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault(); // never let the browser navigate to a dropped file
    depth = 0;
    overlay.hidden = true;
    if (!$("#app").hidden) upload([...e.dataTransfer.files]);
  });

  window.addEventListener("beforeunload", (e) => { if (isBusy()) e.preventDefault(); });

  // Renew image links before they expire, and pick up changes from other devices.
  const refresh = () => { if (state.loaded && api.mediaExpiresSoon()) load({ quiet: true }); };
  setInterval(refresh, 5 * 60_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  viewer.init({
    albumOptions,
    update: updatePhoto,
    download: downloadOne,
    remove: (photo) => deletePhotos([photo.id]),
  });
}

applyIcons();
bind();
api.setSignedOutHandler(() => showLogin("Your session ended. Please sign in again."));
if (!api.isConfigured()) {
  showLogin("Setup needed: set API_URL in config.js (see README).");
} else if (api.isSignedIn()) {
  showApp();
} else {
  showLogin();
}
