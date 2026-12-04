// Try the whole app locally without any accounts:  node tools/dev-server.mjs
// Open http://localhost:8788  (password: local-test-password). Data is lost on exit.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, normalize, sep } from "node:path";
import worker from "../worker/src/index.js";
import { fakeD1, fakeCloudinary, CLOUD } from "./fake-services.mjs";

const PORT = Number(process.env.PORT) || 8788;
const BASE = `http://localhost:${PORT}`;
const SUBPATH = "/image_cloud/"; // mimic the GitHub Pages project path
const site = join(dirname(fileURLToPath(import.meta.url)), "..", "docs");
const cloudinary = fakeCloudinary();

const env = {
  DB: fakeD1(),
  ADMIN_PASSWORD: "local-test-password",
  SESSION_SECRET: "local-session-secret-0123456789abcdef",
  CLOUDINARY_CLOUD_NAME: CLOUD.name,
  CLOUDINARY_API_KEY: CLOUD.key,
  CLOUDINARY_API_SECRET: CLOUD.secret,
  ALLOWED_ORIGIN: BASE,
};

// Route the Worker's outgoing Cloudinary calls to the fake.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  return /(api|res)\.cloudinary\.com/.test(new URL(request.url).host) ? cloudinary.handle(request) : realFetch(request);
};

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = new Request(url, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined });

  let response;
  if (/^\/(api|media)\//.test(url.pathname)) {
    response = await worker.fetch(request, env);
  } else if (url.pathname.startsWith("/cloudinary/")) {
    // The browser uploads here instead of api.cloudinary.com.
    response = await cloudinary.handle(new Request(`https://api.cloudinary.com${url.pathname.slice(11)}`, request));
  } else if (url.pathname === "/") {
    response = new Response(null, { status: 302, headers: { Location: SUBPATH } });
  } else {
    const relative = url.pathname.slice(SUBPATH.length) || "index.html";
    const file = normalize(join(site, relative));
    try {
      if (!url.pathname.startsWith(SUBPATH) || !file.startsWith(site + sep)) throw new Error("outside site");
      let body = await readFile(file);
      if (relative === "config.js") body = `window.PHOTO_CLOUD_CONFIG = { API_URL: "${BASE}" };`;
      response = new Response(body, { headers: { "Content-Type": TYPES[extname(file)] || "text/plain" } });
    } catch {
      response = new Response("Not found", { status: 404 });
    }
  }

  let body = Buffer.from(await response.arrayBuffer());
  if (url.pathname === "/api/uploads/sign") body = Buffer.from(body.toString().replace("https://api.cloudinary.com", `${BASE}/cloudinary`));
  const headers = Object.fromEntries(response.headers);
  headers["content-length"] = body.length;
  res.writeHead(response.status, headers);
  res.end(body);
}).listen(PORT, "127.0.0.1", () => console.log(`Photo Cloud (local test mode): ${BASE}${SUBPATH}`));
