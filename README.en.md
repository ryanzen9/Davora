<p align="center">
  <img src="docs/assets/banner.svg" width="960" alt="Davora (达坞)" />
</p>

<h1 align="center">Your files, your cloud.</h1>

<p align="center"><strong>Davora</strong> (/dəˈvɔːrə/, Chinese: <strong>达坞</strong>) — a lightweight, self-hosted WebDAV file manager built on Cloudflare.</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/ryanzen9/Davora/actions/workflows/ci.yml"><img src="https://github.com/ryanzen9/Davora/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/ryanzen9/Davora/releases"><img src="https://img.shields.io/github/v/release/ryanzen9/Davora?color=242424" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-242424" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" /></a>
</p>

**Before deploying**, enable R2, restrict first access and override the build and deploy commands in the [deployment guide](docs/deployment.en.md). For a local CLI rehearsal, run `bun run deploy --dry-run`.

**Self-host with Docker** using `docker compose up -d` from the source directory. Open https://localhost:8787 and follow the [Compose guide (Chinese)](docs/compose.md) for certificate trust, workerd Beta and backups.

![Davora (达坞) file manager showing sample folders, files and category cards](docs/assets/files.png)

## One workspace, two ways to connect

- Upload, download and organize files in a browser. Browse categories across authorized folders.
- Open the same files in Finder or another WebDAV client. Refresh to see changes committed on other devices.
- Create separate user spaces, set storage quotas and grant read-only or read/write access to specific folders.
- Issue a separate password per device and revoke it without changing your web password.
- Keep files and metadata in your own Cloudflare account. Review service health and audit events.
- Publish selected files from the admin **Public** menu to read-only REST endpoints for metadata and content without sign-in, and revoke access at any time.

## First steps

1. Verify access restrictions, then open the HTTPS homepage. **The first successful visitor becomes the administrator.** Confirm setup before allowing wider access.
2. In **Files**, open your own folder and upload a file. In the account menu, open **WebDAV connections**, create a credential and save the device password when it appears. It is shown only once.
3. Press ⌘K in Finder. Paste the URL from the connection details, for example `https://files.example.org/dav/`. Sign in with your username and device password.

Use **Users → Access** to grant a folder and **Revoke** to disconnect a lost device. If sign-in fails, check the exact folder URL, device password and Access policy. Refresh or remount to clear cached listings. Uploads with a positive Content-Length stream to R2 when the runtime supports streaming and are subject to the Cloudflare request-body limit (100 MB on Free/Pro, 200 MB on Business, up to 5 GB on Enterprise); buffered uploads without Content-Length or without streaming support are limited to 64 MiB. There is no push refresh or offline sync. See [troubleshooting](docs/usage.md) and [protocol limits](docs/architecture.md) in Chinese.

## Name & etymology

**Davora** (`/dəˈvɔːrə/`, Chinese: **达坞**, _dá wù_) combines `DAV` (WebDAV) with `-ora`, a suffix evoking space and domain. Its Chinese name **达坞** echoes the sound and pairs **达** (direct access across web and WebDAV) with **坞** (a private dock and harbor for your files).

## Project resources

React and Vite serve the UI. Hono runs on Cloudflare Workers. D1 stores directory and permission data, and private R2 holds file contents.

[Deployment and upgrades](docs/deployment.en.md) · [Local development (中文)](docs/development.md) · [Changelog](CHANGELOG.md) · [OpenAPI](docs/openapi.json) · [Contributing](CONTRIBUTING.md) · [Issues](https://github.com/ryanzen9/Davora/issues) · [Security](SECURITY.md) · [MIT license](LICENSE)
