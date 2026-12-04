// Small DOM helpers: icons, toasts, dialogs and formatting.

const PATHS = {
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  heart: "M12 20s-8-4.6-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.400 12 20 12 20z",
  chart: "M5 20V10M12 20V4M19 20v-7",
  plus: "M12 5v14M5 12h14",
  logout: "M10 4H5v16h5M15 8l4 4-4 4M19 12H9",
  menu: "M4 6h16M4 12h16M4 18h16",
  moon: "M20 14.5A8 8 0 0 1 9.500 4a8 8 0 1 0 10.5 10.500z",
  upload: "M12 16V4M7 9l5-5 5 5M4 20h16",
  download: "M12 4v12M7 11l5 5 5-5M4 20h16",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.500 4.500L19 7",
  folder: "M3 6h6l2 2h10v11H3z",
  album: "M6 3h12v18l-6-4-6 4z",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  info: "M12 11v6M12 7h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  zoomIn: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4M8 11h6M11 8v6",
  zoomOut: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4M8 11h6",
  left: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
};

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

export const $ = (selector, root = document) => root.querySelector(selector);

/** Create an element. Text is always set as text, never HTML. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export function applyIcons(root = document) {
  for (const node of root.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));
}

export function toast(message, type = "info") {
  const node = el("div", { class: `toast ${type === "error" ? "error" : ""}` }, message);
  $("#toasts").append(node);
  setTimeout(() => node.remove(), type === "error" ? 7000 : 3500);
}

/**
 * Modal dialog. fields: [{name, label, value, options: [[value, label]]}]
 * Resolves to an object of field values, or null if cancelled.
 */
export function ask({ title, message = "", fields = [], ok = "Save", danger = false }) {
  const dialog = $("#dialog");
  $("#dialog-title").textContent = title;
  $("#dialog-message").textContent = message;
  const okButton = $("#dialog-ok");
  okButton.textContent = ok;
  okButton.classList.toggle("danger-fill", danger);
  $("#dialog-fields").replaceChildren(...fields.map((field) => {
    const input = field.options
      ? el("select", { name: field.name }, ...field.options.map(([value, label]) => el("option", { value }, label)))
      : el("input", { name: field.name, required: true, maxLength: 80, autocomplete: "off" });
    input.value = field.value ?? "";
    return el("label", {}, field.label, input);
  }));
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      if (dialog.returnValue !== "ok") return resolve(null);
      resolve(Object.fromEntries(new FormData($("#dialog-form"))));
    }, { once: true });
  });
}

export function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

export const formatDate = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
