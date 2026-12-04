// Full-screen viewer with zoom, pan, swipe and a details panel.
import { mediaUrl } from "./api.js";
import { $, el, formatBytes, formatDate, toast } from "./ui.js";

const viewer = $("#viewer");
const stage = $("#stage");
const img = $("#viewer-img");
const info = $("#info");
const form = $("#info-form");

let list = [];
let index = 0;
let scale = 1, x = 0, y = 0;
let hooks;
let loadId = 0;
let usingOriginal = false;

export const isOpen = () => !viewer.hidden;
const current = () => list[index];

function applyTransform() {
  const maxX = (stage.clientWidth * (scale - 1)) / 2;
  const maxY = (stage.clientHeight * (scale - 1)) / 2;
  x = Math.max(-maxX, Math.min(maxX, x));
  y = Math.max(-maxY, Math.min(maxY, y));
  img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  img.classList.toggle("zoomed", scale > 1);
}

function zoomTo(value) {
  const next = Math.max(1, Math.min(8, value));
  x *= next / scale;
  y *= next / scale;
  scale = next;
  if (scale === 1) x = y = 0;
  applyTransform();
  if (scale > 1.5) loadOriginal();
}

// Swap in the full-resolution file once the user zooms in.
function loadOriginal() {
  if (usingOriginal) return;
  usingOriginal = true;
  const id = loadId;
  const full = new Image();
  full.onload = () => { if (id === loadId) img.src = full.src; };
  full.src = mediaUrl(current().id, "original");
}

function show() {
  const photo = current();
  loadId++;
  usingOriginal = false;
  zoomTo(1);
  $("#viewer-error").hidden = true;
  $(".spinner", stage).hidden = false;
  img.removeAttribute("src");
  img.alt = photo.description || photo.filename;
  img.src = mediaUrl(photo.id, "preview");
  $('[data-v="prev"]').disabled = index === 0;
  $('[data-v="next"]').disabled = index === list.length - 1;
  renderInfo();
}

function renderInfo() {
  const photo = current();
  $("#viewer-name").textContent = photo.filename;
  $('[data-v="favorite"]').classList.toggle("on", photo.favorite);
  $("#info-list").replaceChildren(...[
    ["Name", photo.filename],
    ["Size", formatBytes(photo.bytes)],
    ["Dimensions", `${photo.width} × ${photo.height}`],
    ["Type", photo.format.toUpperCase()],
    ["Uploaded", formatDate(photo.uploadedAt)],
  ].flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
  form.elements.filename.value = photo.filename;
  form.elements.description.value = photo.description;
  form.elements.tags.value = photo.tags.join(", ");
  form.elements.albumId.replaceChildren(...hooks.albumOptions().map(([value, label]) => el("option", { value }, label)));
  form.elements.albumId.value = photo.albumId ?? "";
}

export function open(photos, photoId) {
  list = [...photos];
  index = Math.max(0, list.findIndex((p) => p.id === photoId));
  viewer.hidden = false;
  document.body.style.overflow = "hidden";
  show();
}

export function close() {
  viewer.hidden = true;
  info.hidden = true;
  loadId++;
  img.removeAttribute("src");
  document.body.style.overflow = "";
}

function step(delta) {
  const next = index + delta;
  if (next < 0 || next >= list.length) return;
  index = next;
  show();
}

function removeCurrent() {
  list.splice(index, 1);
  if (!list.length) return close();
  index = Math.min(index, list.length - 1);
  show();
}

export function init(options) {
  hooks = options;

  img.onload = () => { $(".spinner", stage).hidden = true; };
  img.onerror = () => {
    if (!img.getAttribute("src")) return;
    $(".spinner", stage).hidden = true;
    $("#viewer-error").hidden = false;
  };

  const actions = {
    close,
    prev: () => step(-1),
    next: () => step(1),
    "zoom-in": () => zoomTo(scale * 1.5),
    "zoom-out": () => zoomTo(scale / 1.5),
    info: () => { info.hidden = !info.hidden; applyTransform(); },
    download: () => hooks.download(current()),
    favorite: async () => { if (await hooks.update(current(), { favorite: !current().favorite })) renderInfo(); },
    delete: async () => { if (await hooks.remove(current())) removeCurrent(); },
  };
  viewer.addEventListener("click", (e) => {
    const button = e.target.closest("[data-v]");
    if (button) actions[button.dataset.v]();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = form.elements;
    const ok = await hooks.update(current(), {
      filename: f.filename.value,
      description: f.description.value,
      tags: f.tags.value.split(","),
      albumId: f.albumId.value || null,
    });
    if (ok) { renderInfo(); toast("Saved."); }
  });

  document.addEventListener("keydown", (e) => {
    if (!isOpen() || $("#dialog").open) return;
    if (e.key === "Escape") return close();
    if (e.target.closest("input, textarea, select")) return;
    const key = { ArrowLeft: "prev", ArrowRight: "next", "+": "zoom-in", "=": "zoom-in", "-": "zoom-out", i: "info" }[e.key];
    if (key) actions[key]();
  });

  stage.addEventListener("wheel", (e) => { e.preventDefault(); zoomTo(scale * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
  stage.addEventListener("dblclick", (e) => { if (!e.target.closest("button")) zoomTo(scale > 1 ? 1 : 2.5); });

  // Pointer events cover mouse drag, touch swipe and pinch.
  const pointers = new Map();
  let start = null, pinch = null;
  const distance = () => {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  stage.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) start = { x: e.clientX, y: e.clientY, ox: x, oy: y };
    if (pointers.size === 2) { pinch = { distance: distance(), scale }; start = null; }
  });
  stage.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) return zoomTo(pinch.scale * (distance() / pinch.distance));
    if (start && scale > 1) {
      x = start.ox + e.clientX - start.x;
      y = start.oy + e.clientY - start.y;
      applyTransform();
    }
  });
  const release = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (e.type === "pointerup" && start && scale === 1) {
      const dx = e.clientX - start.x;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - start.y)) step(dx < 0 ? 1 : -1);
    }
    if (pointers.size < 2) pinch = null;
    start = null;
  };
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);
}
