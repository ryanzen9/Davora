# workerd 自托管（Beta）

此模式用固定版本 `workerd@1.20261217.1`（兼容日期 2026-12-17）运行 Davora 的 Worker 构建产物。D1、R2、静态资源和定时任务依赖 `--experimental`。已在 macOS arm64 和 Linux amd64 容器验证。单机单实例使用，数据卷必须独占。

## 首次启动

在项目根目录使用 Node.js 24、Bun 和受客户端信任的 PEM 证书。将证书和数据放在静态资源与构建目录之外。

```sh
bun install --frozen-lockfile
bun run build
export DAVORA_TLS_CERT=/etc/davora/fullchain.pem
export DAVORA_TLS_KEY=/etc/davora/privkey.pem
export DAVORA_WORKERD_DATA=/var/lib/davora/workerd
bun run start:workerd
```

默认监听 `127.0.0.1:8787`，可设置 `DAVORA_HOST` 和 `DAVORA_PORT`。先限制网络访问，通过 HTTPS 打开站点创建首个管理员，再向用户开放。容器中监听 `0.0.0.0` 时只发布 HTTPS 端口。保留原始 Host，客户端 Origin 必须与公开地址一致。

- Node.js 负责 TLS、进程管理与流式转发，workerd 在随机回环端口处理请求。仅设置 `X-Forwarded-Proto` 会使管理 API 返回 HTTP 400。入口覆盖客户端 IP 和内部令牌，Worker 校验每次启动生成的令牌后重建 HTTPS URL。额外反代的转发头不会用于识别客户端，登录限速将按直接连接的代理 IP 计算。
- `DAVORA_WORKERD_DATA` 默认是 `./data/workerd`。启动器先用 `workerd test` 运行不监听 HTTP 的迁移模块，再用 `workerd serve` 启动服务。两次调用共享 Worker 名称、绑定和 `--data-dir`。每个 SQL 文件与版本记录在同一 D1 批次提交。迁移失败会阻止启动。无需 Cloudflare 凭据、云端数据库、开发模拟器或手工查找 SQLite 文件。
- `WORKERD_ISOLATE_MEMORY_MB` 默认 256，允许 128 至 3584。这是单个 isolate 的限制。容器还需为 Node.js、其他 isolate、缓存和原生内存预留空间。本次容器冒烟测试使用 768 MiB 总限制。已知长度上传走定长流，未知长度沿用 Worker 的 64 MiB 缓冲上限。
- 构建产物仅声明一个 UTC 03:00 的定时任务，由 workerd 调用共享清理入口。不要再配置外部定时器。停机期间不保证补跑。启动时忽略 `observability` 与 `previewUrls` 的提示属于本地运行时限制，请采集进程日志。

## 验证、升级与恢复

`bun run test:workerd` 使用 OpenSSL 和临时数据目录，验证 HTTPS、权限、REST、WebDAV、重启、D1 回滚和 R2 读写。构建后也可设置 `DAVORA_TEST_WORKERD_IMAGE` 并运行 `node scripts/test-management-https.mjs --workerd`，使用支持上述环境变量的本地镜像重建容器。该路径验证外部协议，直接绑定测试在本机运行。

定时调度可在隔离测试卷上加速复核。复制构建目录，仅在副本的 worker.config.json 中把唯一的计划改为 `* * * * *`，通过测试绑定在 auth_attempts 写入 window 为 1 的临时记录。记录一次 scheduled 调用并确认下一分钟该记录被删除。不要修改实际服务配置。

1. 升级前停止入口并等待 workerd 退出，完整备份数据目录、当前代码版本、锁文件、证书和配置。避免在线单独复制数据库或对象子目录。
2. 先在备份副本上以新版本构建并启动，检查迁移日志、管理登录、原 DAV 凭据、Range 下载和共享授权。验证后再切换正式卷。
3. 恢复时停止服务，将整卷备份还原到空目录，用备份对应版本重新构建，指向恢复目录启动。不要把旧程序直接接到已升级的卷。实验性存储布局可能随版本变化。
4. 跨模式迁移或需要可移植备份时，使用[迁移工具](migration.md)从 HTTPS 入口导出/导入带版本归档，不直接复制实验性 workerd 数据目录；目标必须是全新实例。
