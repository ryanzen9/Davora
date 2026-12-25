<p align="center">
  <img src="docs/assets/banner.svg" width="960" alt="Davora" />
</p>

<h1 align="center">你的云端文件空间。</h1>

<p align="center">基于 Cloudflare 的轻量自托管 WebDAV 文件管理服务。</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/ryanzen9/Davora/actions/workflows/ci.yml"><img src="https://github.com/ryanzen9/Davora/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-242424" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" /></a>
</p>

启用 R2，点击上方 **Deploy to Cloudflare**，在向导中设置并保存至少 32 个字符的随机密钥 `DAVORA_SETUP_KEY`。保留默认构建和部署命令即可。[部署指南](docs/deployment.md) · 0.1.0 正在准备中，尚未正式发布。

![Davora 文件管理界面，展示示例目录、文件和分类卡片](docs/assets/files.png)

## 一个空间，两种访问方式

- 在浏览器中上传、下载、整理文件，按类型浏览所有获授权的目录。
- 用 Finder 等 WebDAV 客户端直接访问同一批文件。其他设备刷新后可看到已提交的更改。
- 为用户创建独立空间，按目录授予只读或读写权限，设置存储配额。
- 为每台设备签发独立密码，随时单独撤销，无需更改网页登录密码。
- 在自己的 Cloudflare 账户中管理服务、文件和元数据，查看系统状态与审计记录。

## 首次使用

1. 打开部署后的 HTTPS 地址，在 **Setup key** 中填入部署时保存的密钥，设置独立的管理员用户名和密码。
2. 进入 **Files**，打开自己的目录并上传文件。在账户菜单的 **WebDAV connections** 创建设备凭据，保存只显示一次的密码。
3. 在 Finder 按 ⌘K，输入连接详情中的地址，例如 `https://files.example.org/dav/`。使用用户名和设备密码登录。

单文件上限 16 MiB。支持在线读写，不提供实时推送或离线同步。查看[客户端与故障排查](docs/usage.md)及[协议限制](docs/architecture.md)。

## 项目资料

React + Vite 提供网页界面，Hono 运行在 Cloudflare Workers 上，D1 保存目录与权限，私有 R2 存放文件内容。

[部署与升级](docs/deployment.md) · [本地开发](docs/development.md) · [OpenAPI](docs/openapi.json) · [贡献指南](CONTRIBUTING.md) · [报告问题](https://github.com/ryanzen9/Davora/issues) · [安全报告](SECURITY.md) · [MIT 许可](LICENSE)
