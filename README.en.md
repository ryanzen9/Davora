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
  <a href="https://github.com/ryanzen9/Davora/releases"><img src="https://img.shields.io/github/v/release/ryanzen9/Davora?color=087568" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-087568" alt="MIT License" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/files-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/files.png" />
    <img src="docs/assets/files.png" alt="Davora (达坞) file manager showing sample folders, files and category cards" />
  </picture>
</p>

## Choose a deployment

| Mode                     | Best for                              | Storage                                      |
| ------------------------ | ------------------------------------- | -------------------------------------------- |
| Standalone (recommended) | A NAS or a server you control         | SQLite and files on disk                     |
| workerd (Beta)           | Running the Worker on your own server | Local D1 and R2 in an isolated volume        |
| Cloudflare Workers       | Managed hosting without a server      | D1 and private R2 in your Cloudflare account |

### Cloudflare Workers

Follow the [deployment guide](docs/deployment.en.md) to configure the build command and D1 migrations. Once configured, deploy with the button below.

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" /></a>
</p>

### Standalone · Linux without Docker

Run as a regular user on Linux x86-64 or ARM64 with glibc, libstdc++, OpenSSL, curl, tar and sha256sum. Review the installer before piping it to your shell.

```sh
curl -fsSL https://github.com/ryanzen9/Davora/releases/latest/download/install.sh | sh
```

The installer verifies the archive, runs the bundled Node.js in the foreground and keeps data under `~/.local/share/davora/data`. Open https://localhost:8787 to create your administrator account. Press Ctrl+C to stop. Running the command again starts the latest stable release. Back up before upgrading.

### Standalone · Docker

Docker pulls the image and starts a persistent service on https://localhost:8787.

```sh
docker run -d --pull=always --name davora-standalone --init --restart unless-stopped \
  --stop-timeout 20 --memory 512m -p 127.0.0.1:8787:8787 \
  -v davora-standalone-data:/data ghcr.io/ryanzen9/davora-standalone:latest
```

### workerd · Docker (Beta)

This mode uses local D1 and R2 on a separate volume at https://localhost:8788.

```sh
docker run -d --pull=always --name davora-workerd --init --restart unless-stopped \
  --stop-timeout 20 --memory 768m -p 127.0.0.1:8788:8787 \
  -v davora-workerd-data:/data ghcr.io/ryanzen9/davora-workerd:beta
```

### First sign-in

Open https://localhost:8787 (8788 for workerd). Check the self-signed certificate fingerprint against startup output or `docker logs davora-standalone` before trusting it. Create the administrator before exposing the service. On a remote server, forward the port with `ssh -L 8787:127.0.0.1:8787 user@host`.

For reproducible deployments, use the digest-pinned Compose files attached to the release. From source, run `docker compose up -d` or `docker compose -f compose.workerd.yml up -d`. See the [Compose guide](docs/compose.md) for custom TLS, proxies, backups and upgrades.

## Features

- Upload, download and organize files in a browser. Browse categories across authorized folders.
- Open the same files in Finder or another WebDAV client. Refresh to see changes committed on other devices.
- Create separate user spaces, set storage quotas and grant read-only or read/write access to specific folders.
- Issue a separate password per device and revoke it without changing your web password.
- Keep files and metadata in your own Cloudflare account. Review service health and audit events.
- Publish selected files or non-root folders from the admin **Public** menu or directly from the **Files** row actions to read-only REST endpoints (folders support browsing nested subfolders and downloading contained files without sign-in), and revoke access at any time.

## First steps

1. Verify access restrictions, then open the HTTPS homepage. **The first successful visitor becomes the administrator.** Confirm setup before allowing wider access.
2. In **Files**, open your own folder and upload a file. In the account menu, open **WebDAV connections**, create a credential and save the device password when it appears. It is shown only once.
3. Press ⌘K in Finder. Paste the URL from the connection details, for example `https://files.example.org/dav/`. Sign in with your username and device password.

Use **Users → Access** to grant a folder and **Revoke** to disconnect a lost device. If sign-in fails, check the exact folder URL, device password and Access policy. Refresh or remount to clear cached listings. Uploads with a positive Content-Length stream to R2 when the runtime supports streaming and are subject to the Cloudflare request-body limit (100 MB on Free/Pro, 200 MB on Business, up to 5 GB on Enterprise); buffered uploads without Content-Length or without streaming support are limited to 64 MiB. There is no push refresh or offline sync. See [troubleshooting](docs/usage.md) and [protocol limits](docs/architecture.md) in Chinese.

## Project resources

[Deployment and upgrades](docs/deployment.en.md) · [Migration, backup and recovery](docs/migration.en.md) · [Validation records](docs/validation.en.md) · [Local development (中文)](docs/development.md) · [Changelog](CHANGELOG.md) · [OpenAPI](docs/openapi.json) · [Contributing](CONTRIBUTING.md) · [Issues](https://github.com/ryanzen9/Davora/issues) · [Security](SECURITY.md) · [MIT license](LICENSE)
