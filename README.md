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
  <a href="https://github.com/ryanzen9/Davora/releases"><img src="https://img.shields.io/github/v/release/ryanzen9/Davora?color=087568" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-087568" alt="MIT License" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/files-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/files.png" />
    <img src="docs/assets/files.png" alt="达坞 Davora 文件管理界面，展示示例目录、文件和分类卡片" />
  </picture>
</p>

## 选择部署方式

| 模式               | 适用场景                  | 数据位置                              |
| ------------------ | ------------------------- | ------------------------------------- |
| Standalone（推荐） | NAS、家庭服务器或 VPS     | 本机 SQLite 和磁盘文件                |
| workerd（Beta）    | 在自己的服务器运行 Worker | 独立卷中的本地 D1 和 R2               |
| Cloudflare Workers | 无需维护服务器            | 你的 Cloudflare 账户中的 D1 和私有 R2 |

### Cloudflare Workers

参考[部署指南](docs/deployment.md)配置构建命令和 D1 迁移。确认配置后使用下方按钮部署。

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" /></a>
</p>

### Standalone · Linux 原生运行

适用于使用 glibc 的 x86-64 和 ARM64 Linux。需要 libstdc++、OpenSSL、curl、tar 和 sha256sum，无需 Docker 或预装 Node.js。建议先审阅安装脚本，再用普通用户执行。

```sh
curl -fsSL https://github.com/ryanzen9/Davora/releases/latest/download/install.sh | sh
```

脚本会校验压缩包，用内置 Node.js 在前台启动服务，数据保存在 `~/.local/share/davora/data`。打开 https://localhost:8787 创建管理员，按 Ctrl+C 停止。再次执行命令会启动最新正式版，升级前请先备份。

### Standalone · Docker 快速启动

一条命令拉取镜像、创建持久卷并后台启动，访问 https://localhost:8787 。

```sh
docker run -d --pull=always --name davora-standalone --init --restart unless-stopped \
  --stop-timeout 20 --memory 512m -p 127.0.0.1:8787:8787 \
  -v davora-standalone-data:/data ghcr.io/ryanzen9/davora-standalone:latest
```

### workerd · Docker 快速启动（Beta）

使用独立卷保存本地 D1 和 R2，访问 https://localhost:8788 。

```sh
docker run -d --pull=always --name davora-workerd --init --restart unless-stopped \
  --stop-timeout 20 --memory 768m -p 127.0.0.1:8788:8787 \
  -v davora-workerd-data:/data ghcr.io/ryanzen9/davora-workerd:beta
```

### 首次登录

默认只监听本机。打开对应地址，对照启动输出或 `docker logs davora-standalone`（workerd 使用 `docker logs davora-workerd`）核验自签名证书指纹，再信任证书、创建管理员。远程主机可先用 `ssh -L 8787:127.0.0.1:8787 user@host` 建立隧道。首次设置完成后再开放外部访问。

需要锁定版本时，使用发布页附带的 Compose 文件，镜像已按摘要固定。也可从源码目录执行 `docker compose up -d` 或 `docker compose -f compose.workerd.yml up -d`。自有证书、反向代理、备份与升级见 [Compose 指南](docs/compose.md)。

## 功能

- 在浏览器中上传、下载、整理文件，按类型浏览所有获授权的目录。
- 用 Finder 等 WebDAV 客户端直接访问同一批文件。其他设备刷新后可看到已提交的更改。
- 为用户创建独立空间，按目录授予只读或读写权限，设置存储配额。
- 为每台设备签发独立密码，随时单独撤销，无需更改网页登录密码。
- 在自己的 Cloudflare 账户中管理服务、文件和元数据，查看系统状态与审计记录。
- 在后台 **Public** 菜单或 **Files** 文件列表右侧操作栏选择指定文件或非根目录文件夹，通过无需登录的只读 REST 接口开放元数据和内容（文件夹支持遍历子级目录与下载内部文件），可随时取消发布。

## 首次使用

1. 确认访问限制有效后，打开 HTTPS 首页创建管理员。**第一个成功提交的人将成为管理员**。确认初始化完成后再开放所需入口。
2. 进入 **Files**，打开自己的目录并上传文件。在账户菜单的 **WebDAV connections** 创建设备凭据，保存只显示一次的密码。
3. 在 Finder 按 ⌘K，输入连接详情中的地址，例如 `https://files.example.org/dav/`。使用用户名和设备密码登录。

带 Content-Length 的上传在运行时支持流式写入时会流式写入 R2，大小受 Cloudflare 请求体上限约束（Free/Pro 100 MB、Business 200 MB、Enterprise 最高 5 GB）；无 Content-Length 或运行时不支持流式写入时采用有界缓冲，上限 64 MiB。支持在线读写，不提供实时推送或离线同步。查看[客户端与故障排查](docs/usage.md)及[协议限制](docs/architecture.md)。

## 项目资料

[部署与升级](docs/deployment.md) · [迁移、备份与恢复](docs/migration.md) · [验证记录](docs/validation.md) · [本地开发](docs/development.md) · [变更日志](CHANGELOG.md) · [OpenAPI](docs/openapi.json) · [贡献指南](CONTRIBUTING.md) · [报告问题](https://github.com/ryanzen9/Davora/issues) · [安全报告](SECURITY.md) · [MIT 许可](LICENSE)
