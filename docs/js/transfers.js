// Uploads and downloads, with the progress panel they share.
import { uploadPhoto, mediaUrl } from "./api.js";
import { $, el, toast, formatBytes, plural } from "./ui.js";
import { ZipBuilder, uniqueName } from "./zip.js";

const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
const ZIP_PART_LIMIT = 500 * 1024 * 1024;
let active = 0;

function panel(title) {
  $("#transfers").hidden = false;
  $("#transfers-title").textContent = title;
}

function row(name) {
  const bar = el("progress", { max: 1, value: 0 });
  const status = el("span", {}, "Waiting");
  const item = el("li", {}, el("div", {}, el("span", {}, name), status), bar);
  $("#transfers-list").append(item);
  return {
    progress(value, text) { bar.value = value; status.textContent = text ?? `${Math.round(value * 100)}%`; },
    done(text = "Done") { bar.value = 1; status.textContent = text; },
    fail(message) { bar.remove(); status.textContent = "Failed"; item.classList.add("failed"); item.append(el("div", {}, message)); },
  };
}

function begin(title) {
  if (!active++) $("#transfers-list").replaceChildren();
  panel(title);
}
const end = () => { active--; };

export const isBusy = () => active > 0;

function validate(file, maxBytes) {
  const extension = file.name.split(".").pop().toLowerCase();
  if (!TYPES[extension] || (file.type && !Object.values(TYPES).includes(file.type))) return "Unsupported type. Use JPG, PNG, WEBP or GIF.";
  if (!file.size) return "The file is empty.";
  if (file.size > maxBytes) return `Too large (${formatBytes(file.size)}). The limit is ${formatBytes(maxBytes)}.`;
  return null;
}

export async function uploadFiles(files, { albumId, maxBytes, onUploaded }) {
  if (!files.length) return;
  begin(`Uploading ${plural(files.length, "photo")}`);
  const queue = [];
  let failed = 0;
  for (const file of files) {
    const item = row(file.name);
    const problem = validate(file, maxBytes);
    if (problem) { item.fail(problem); failed++; }
    else queue.push({ file, item });
  }

  let succeeded = 0;
  const worker = async () => {
    for (let job; (job = queue.shift()); ) {
      try {
        job.item.progress(0);
        const photo = await uploadPhoto(job.file, albumId, (p) => job.item.progress(p * 0.98));
        job.item.done("Uploaded");
        succeeded++;
        onUploaded(photo);
      } catch (error) {
        failed++;
        job.item.fail(error.message);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  end();
  panel(failed ? `${succeeded} uploaded, ${failed} failed` : `${plural(succeeded, "photo")} uploaded`);
  if (succeeded) toast(`${plural(succeeded, "photo")} uploaded.`);
  if (failed) toast(`${plural(failed, "file")} could not be uploaded.`, "error");
}

function save(url, name) {
  const link = el("a", { href: url, download: name, rel: "noopener" });
  document.body.append(link);
  link.click();
  link.remove();
}

/** The original file, streamed to disk by the browser (dl=1 sets the filename). */
export const downloadOne = (photo) => save(mediaUrl(photo.id, "original", true), photo.filename);

async function fetchOriginal(photo) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(mediaUrl(photo.id, "original"));
      if (!res.ok) throw new Error(`Download failed (${res.status}).`);
      return await res.blob();
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((r) => setTimeout(r, attempt * 800));
    }
  }
}

export async function downloadZip(photos, label = "photos") {
  if (!photos.length) return toast("There are no photos to download.");
  if (photos.length === 1) return downloadOne(photos[0]);

  begin(`Preparing ZIP of ${plural(photos.length, "photo")}`);
  const item = row(`${label}.zip`);

  // Split very large selections so the browser does not run out of memory.
  const groups = [[]];
  let size = 0;
  for (const photo of photos) {
    const group = groups.at(-1);
    if (group.length && (size + photo.bytes > ZIP_PART_LIMIT || group.length >= 5000)) { groups.push([photo]); size = photo.bytes; }
    else { group.push(photo); size += photo.bytes; }
  }

  let done = 0;
  const missing = [];
  try {
    for (const [index, group] of groups.entries()) {
      const zip = new ZipBuilder();
      const used = new Set();
      for (let i = 0; i < group.length; i += 3) {
        const batch = group.slice(i, i + 3);
        const blobs = await Promise.all(batch.map((p) => fetchOriginal(p).catch(() => null)));
        for (const [j, blob] of blobs.entries()) {
          if (blob) await zip.add(uniqueName(batch[j].filename, used), blob, new Date(batch[j].uploadedAt));
          else missing.push(batch[j].filename);
          done++;
          item.progress(done / photos.length, `${done} / ${photos.length}`);
        }
      }
      if (!zip.central.length) continue;
      const url = URL.createObjectURL(zip.finish());
      save(url, groups.length > 1 ? `${label}-part${index + 1}.zip` : `${label}.zip`);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
    if (missing.length === photos.length) throw new Error("None of the photos could be downloaded.");
    item.done(missing.length ? `${missing.length} missing` : "Saved");
    panel("Download ready");
    if (missing.length) toast(`Not included (download failed): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}`, "error");
  } catch (error) {
    item.fail(error.message);
    panel("Download failed");
    toast(error.message, "error");
  } finally {
    end();
  }
}
