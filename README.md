# Photo Cloud

A private, personal photo library. The website runs on GitHub Pages, originals are stored in Cloudinary, and a small free Cloudflare Worker guards access.

Site address once deployed: `https://phetnadear96-byte.github.io/image_cloud/`

## Features

- Upload by button or drag-and-drop, several at once, with progress (JPG, PNG, WEBP, GIF)
- Grid with thumbnails, search by filename or tag, sort by newest, oldest or name
- Full-screen viewer with zoom, pinch, swipe, keyboard shortcuts and details
- Download one original, a selection as ZIP, or everything in the current view
- Albums, folders (one level), move, favorites, descriptions, tags, bulk delete
- Storage dashboard, light and dark mode, works on phones

## How it works

```
Browser (GitHub Pages) ──login, albums, images──▶ Cloudflare Worker ──▶ D1 database
        │                                              │
        └──── signed upload ────▶ Cloudinary ◀── signed fetch / delete
```

A static site cannot keep a secret, and unsigned upload presets cannot protect, list or delete photos. So the Worker holds the secrets. **You do not need an upload preset.**

```
docs/               the website (this folder is what GitHub Pages publishes)
  config.js         the only frontend setting: your Worker URL
worker/             the API: src/index.js, schema.sql, wrangler.toml
tools/              local test mode (fake Cloudinary and database)
tests/              automated tests
```

## Setup (about 20 minutes)

You need free accounts at [GitHub](https://github.com), [Cloudinary](https://cloudinary.com) and [Cloudflare](https://dash.cloudflare.com/sign-up), plus [Node.js](https://nodejs.org) 22 or newer.

### 1. Cloudinary

1. Sign up and open the dashboard.
2. Under **Settings → API Keys**, note the **Cloud name**, **API key** and **API secret**.
3. Nothing else is needed. Photos are uploaded with delivery type `authenticated`, so they cannot be opened without a server-generated signature.

### 2. Cloudflare Worker and database

In a terminal:

```powershell
cd worker
npx wrangler login
npx wrangler d1 create photo-cloud
```

Open `worker/wrangler.toml` and set:

| Setting | Value |
|---|---|
| `CLOUDINARY_CLOUD_NAME` | your cloud name |
| `CLOUDINARY_API_KEY` | your API key |
| `ALLOWED_ORIGIN` | `https://phetnadear96-byte.github.io` (no path, no trailing slash) |
| `database_id` | the ID printed by `d1 create` |
| `MAX_FILE_MB` | `10` matches the Cloudinary free plan |

If `d1 create` offers to add the database to the config for you, say no and paste the ID yourself.

Create the tables, deploy, then add the three secrets (each command prompts for the value):

```powershell
npx wrangler d1 execute photo-cloud --remote --file=schema.sql
npx wrangler deploy
npx wrangler secret put CLOUDINARY_API_SECRET
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
```

- `ADMIN_PASSWORD` is your login. At least 12 characters; use a long, unique one.
- `SESSION_SECRET` is random text of at least 32 characters. Generate one with:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

`deploy` prints the Worker URL, such as `https://photo-cloud-api.yourname.workers.dev`.

### 3. Point the website at the Worker

Edit `docs/config.js` and set `API_URL` to the Worker URL.

### 4. GitHub repository

```powershell
git add -A
git commit -m "Configure API URL"
git push
```

For a brand new copy of the project:

```powershell
git init
git add -A
git commit -m "Initial commit"
git remote add origin https://github.com/phetnadear96-byte/image_cloud.git
git branch -M main
git push -u origin main
```

### 5. GitHub Pages

In the repository: **Settings → Pages → Build and deployment → Deploy from a branch**, choose **main** and **/docs**, then **Save**. After a minute or two the site is live.

GitHub Pages on a free account requires a **public** repository. That is fine here: the code contains no secrets and no photos.

### 6. Check the real deployment

Sign in, upload a photo, open it, download it, download two as a ZIP, delete one, and sign in from your phone. In the Cloudinary console the assets should show as *authenticated*.

## Authentication and privacy

- One owner, one password, checked by the Worker. There is no sign-up page.
- Signing in gives a 7-day session token. Five wrong attempts from one address block it for 15 minutes.
- Images are served only through the Worker, using a separate token that expires within 3 hours. Cloudinary delivery URLs are never sent to the browser.
- **Change the password** (or sign out every device): `npx wrangler secret put ADMIN_PASSWORD`.
- An image link copied from the browser works for anyone holding it until it expires.
- Your browser may keep viewed images in its cache for an hour. Clear it on shared computers.
- All Pages sites under `phetnadear96-byte.github.io` share browser storage, so do not publish untrusted code in your other repositories.
- Anyone with access to your Cloudinary or Cloudflare account can reach your photos. Turn on two-factor authentication for both, and for GitHub.
- To add a second lock (one-time codes, Google login), you would put the API behind Cloudflare Access. That needs extra code and is not included.

## Downloading

- The viewer's download button and ZIPs fetch the stored original, with no resizing or recompression.
- Original filenames are kept. Duplicates inside one ZIP get ` (2)`, ` (3)`.
- ZIPs are built in the browser and split into parts of about 500 MB. For very large libraries use a computer, not a phone, and allow multiple downloads if the browser asks.

## Limits of the free plans

Check current figures on each provider's pricing page.

- Cloudinary: images up to 10 MB and monthly credits shared by storage, bandwidth and transformations. Downloading everything uses bandwidth.
- Cloudflare Workers and D1: generous daily request limits for personal use; each image view is one request.
- This is designed for thousands of photos, not hundreds of thousands.
- Keep a second copy of anything irreplaceable. "Download all" from the Photos view does this.

## Updating the website

- **Look and behavior:** edit files in `docs/`, then `git add -A; git commit -m "Update"; git push`. Hard-refresh the browser.
- **API:** edit `worker/src/index.js`, then `cd worker; npx wrangler deploy`. A `git push` alone does not update the Worker.
- If you set variables in the Cloudflare dashboard, note that `wrangler deploy` replaces them with those in `wrangler.toml`.

## Local test mode

No accounts needed:

```powershell
node tools/dev-server.mjs
```

Open `http://localhost:8788` and sign in with `local-test-password`. Cloudinary and the database are simulated, images are not resized, and everything is lost when you stop it.

Run the tests with `node --test tests/api.test.mjs`.

## Troubleshooting

| Message | Fix |
|---|---|
| Setup needed: set API_URL | Edit `docs/config.js` and push |
| Cannot reach the server | `API_URL` wrong, or `ALLOWED_ORIGIN` does not exactly match the site origin |
| Server is not configured. Missing… | Add the named secret or variable, then deploy |
| Invalid Signature on upload | The stored secret is wrong. Run `powershell -ExecutionPolicy Bypass -File tools\set-cloudinary-secret.ps1`, which checks it before saving |
| Could not delete | Retry; the record is kept until Cloudinary confirms |
| Something went wrong on the server | Run `npx wrangler tail` and repeat the action. Check that `schema.sql` was run with `--remote` |

A photo that uploads but cannot be recorded (for example, the connection drops at that moment) stays in Cloudinary's `photo-cloud` folder without appearing in the app. Delete it there and upload again.
