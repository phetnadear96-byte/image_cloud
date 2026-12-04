// Minimal ZIP writer ("store" method: photos are already compressed).
// No ZIP64, so callers must keep each archive well below 4 GB and 65,535 files.

const TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Keep original names; add " (2)" etc. only when two files would collide. */
export function uniqueName(name, used) {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "_") || "photo";
  const dot = clean.lastIndexOf(".");
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : "";
  let candidate = clean;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function header(size, fields) {
  const view = new DataView(new ArrayBuffer(size));
  let offset = 0;
  for (const [value, width] of fields) {
    if (width === 2) view.setUint16(offset, value, true);
    else view.setUint32(offset, value, true);
    offset += width;
  }
  return new Uint8Array(view.buffer);
}

export class ZipBuilder {
  parts = [];
  central = [];
  offset = 0;

  async add(name, blob, date = new Date()) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const day = (Math.max(date.getFullYear() - 1980, 0) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    // version, flags (UTF-8), method, time, date, crc, sizes, name length, extra length
    const common = [[20, 2], [0x0800, 2], [0, 2], [time, 2], [day, 2], [crc, 4], [blob.size, 4], [blob.size, 4], [nameBytes.length, 2], [0, 2]];
    const local = header(30, [[0x04034b50, 4], ...common]);
    this.central.push(header(46, [[0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [this.offset, 4]]), nameBytes);
    this.parts.push(local, nameBytes, blob);
    this.offset += local.length + nameBytes.length + blob.size;
  }

  finish() {
    const count = this.central.length / 2;
    const size = this.central.reduce((total, part) => total + part.length, 0);
    const end = header(22, [[0x06054b50, 4], [0, 2], [0, 2], [count, 2], [count, 2], [size, 4], [this.offset, 4], [0, 2]]);
    return new Blob([...this.parts, ...this.central, end], { type: "application/zip" });
  }
}
