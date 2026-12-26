<p align="center">
  <img src="docs/assets/banner.svg" width="960" alt="达坞 Davora" />
</p>

<h1 align="center">你的云端文件空间。</h1>

<p align="center"><strong>达坞 Davora</strong>（/dəˈvɔːrə/）— 基于 Cloudflare 的轻量自托管 WebDAV 文件管理服务。</p>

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

**部署前**请先启用 R2、限制首次访问，并按[部署指南](docs/deployment.md)修改构建和部署命令。也可以通过 CLI 运行 `bun run deploy --dry-run` 本地预演。

**Docker 自托管**：在源码目录运行 `docker compose up -d`，访问 https://localhost:8787 。首次设置信任证书、workerd Beta 和备份恢复见 [Compose 指南](docs/compose.md)。

![达坞 Davora 文件管理界面，展示示例目录、文件和分类卡片](docs/assets/files.png)

## 一个空间，两种访问方式

- 在浏览器中上传、下载、整理文件，按类型浏览所有获授权的目录。
- 用 Finder 等 WebDAV 客户端直接访问同一批文件。其他设备刷新后可看到已提交的更改。
- 为用户创建独立空间，按目录授予只读或读写权限，设置存储配额。
- 为每台设备签发独立密码，随时单独撤销，无需更改网页登录密码。
- 在自己的 Cloudflare 账户中管理服务、文件和元数据，查看系统状态与审计记录。
- 在后台 **Public** 菜单选择指定文件，通过无需登录的只读 REST 接口开放元数据和内容，可随时取消发布。

## 首次使用

1. 确认访问限制有效后，打开 HTTPS 首页创建管理员。**第一个成功提交的人将成为管理员**。确认初始化完成后再开放所需入口。
2. 进入 **Files**，打开自己的目录并上传文件。在账户菜单的 **WebDAV connections** 创建设备凭据，保存只显示一次的密码。
3. 在 Finder 按 ⌘K，输入连接详情中的地址，例如 `https://files.example.org/dav/`。使用用户名和设备密码登录。

带 Content-Length 的上传在运行时支持流式写入时会流式写入 R2，大小受 Cloudflare 请求体上限约束（Free/Pro 100 MB、Business 200 MB、Enterprise 最高 5 GB）；无 Content-Length 或运行时不支持流式写入时采用有界缓冲，上限 64 MiB。支持在线读写，不提供实时推送或离线同步。查看[客户端与故障排查](docs/usage.md)及[协议限制](docs/architecture.md)。

## 名称由来

**达坞 Davora**（英文 `/dəˈvɔːrə/`，中文 `dá wù`）由 `DAV`（WebDAV）与表示空间、领域的后缀 `-ora` 组合而成。中文名「达坞」取音意双关：「达」呼应 `DAV` 读音与 Web / WebDAV 双端直达，「坞」喻指私密停泊与随时挂载的文件港湾。

## 项目资料

React + Vite 提供网页界面，Hono 运行在 Cloudflare Workers 上，D1 保存目录与权限，私有 R2 存放文件内容。

[部署与升级](docs/deployment.md) · [本地开发](docs/development.md) · [变更日志](CHANGELOG.md) · [OpenAPI](docs/openapi.json) · [贡献指南](CONTRIBUTING.md) · [报告问题](https://github.com/ryanzen9/Davora/issues) · [安全报告](SECURITY.md) · [MIT 许可](LICENSE)
