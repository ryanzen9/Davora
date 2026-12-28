# Docker Compose 自托管

在包含 Dockerfile 的源码根目录执行。宿主只需 Docker Engine 和现代 Docker Compose 插件。默认使用本地同标签镜像，缺失时在 Docker 内根据锁文件构建。首次构建需要联网，无需 Cloudflare 凭据、宿主 Node.js、Bun 或手工 SQL。源码目录中的镜像标签仅供本地构建。使用预构建镜像时，请从 [GitHub Release](https://github.com/ryanzen9/Davora/releases/latest) 下载对应的 Compose 附件到空目录。附件按镜像摘要固定版本，并在本机缺少镜像时自动拉取，无需源码或 Dockerfile。首次发布前请使用源码构建。

| 模式            | 启动                                          | 入口                   | 默认卷                              |
| --------------- | --------------------------------------------- | ---------------------- | ----------------------------------- |
| Standalone      | `docker compose up -d`                        | https://localhost:8787 | `davora-standalone_standalone-data` |
| workerd（Beta） | `docker compose -f compose.workerd.yml up -d` | https://localhost:8788 | `davora-workerd_workerd-data`       |

下文以 Standalone 为例。workerd 命令都要加 `-f compose.workerd.yml`，并替换端口、镜像和卷名。两个项目可并存，禁止共用数据目录。不要让多个实例同时使用同一卷。

## 首次访问和证书

1. 保留默认回环绑定。远程主机可先用 `ssh -L 8787:127.0.0.1:8787 user@host` 建隧道。运行 `docker compose ps` 等到 healthy，通过 `docker compose logs davora` 查看证书 SHA-256 指纹。
2. 首次启动自动生成 localhost、127.0.0.1 和 ::1 的一年期自签名证书。执行 `docker compose cp davora:/data/tls/cert.pem ./davora-local.crt` 导出公钥证书。核对指纹后在客户端信任该证书。macOS 可在钥匙串访问中导入并为 SSL 设置信任。私钥只保留在服务端。证书过期前应换用自有证书。
3. 通过浏览器创建首位管理员，退出后重新登录。在 Files 的 WebDAV connections 创建设备密码。Finder 按 ⌘K 输入 `https://localhost:8787/dav/`，用用户名和设备密码登录，尝试复制、改名和下载。完成初始化、证书和访问控制配置后再考虑对外开放。
4. 自有域名需在 `.env` 设置 `DAVORA_CERT_DIR` 为含 `cert.pem`（完整证书链）和 `key.pem` 的绝对目录。文件须在挂载目录内且容器 UID 1000 可读，私钥避免其他用户可读。证书必须覆盖公开域名。更新后运行 `docker compose up -d --force-recreate`。

## 配置和反向代理

可复制 `.env.example` 为 `.env`，按需修改绑定地址、端口、内存及宿主数据路径。默认 Standalone 512 MiB，workerd 768 MiB，其中每个 isolate 默认上限 256 MiB。大文件和并发上传需预留内存及临时磁盘空间。详见 [workerd 限制](workerd.md)。

进程使用 UID/GID 1000。自定义宿主目录须预先创建并允许该用户读写。Standalone 的 `/data/database`、`/data/files` 分别保存 SQLite 与对象，workerd 使用 `/data/workerd`。默认 TLS 文件也在各自卷中。不要将数据或证书放入源码与静态资源目录。

已有代理可直接转发至回环 HTTPS 入口。校验上游证书并设置正确的 TLS SNI。保留含非标准端口的公开 Host、Origin、Destination 和 Authorization，允许 WebDAV 方法和流式请求。默认忽略客户端转发头，登录限速按直接连接地址计算。

如需真实客户端 IP，生成至少 32 字符的高熵随机值，将相同的值配置到 `DAVORA_PROXY_SECRET` 和受控代理。启用后所有请求都必须经过该代理。代理只接受预期域名，并覆盖客户端传入的以下请求头。以 Nginx 的 HTTPS server 为例，替换占位符并保护配置文件权限。

```nginx
location / {
    proxy_pass https://127.0.0.1:8787;
    proxy_ssl_server_name on;
    proxy_ssl_name localhost;
    proxy_ssl_trusted_certificate /etc/nginx/davora-local.crt;
    proxy_ssl_verify on;
    proxy_set_header Host $http_host;
    proxy_set_header X-Davora-Proxy <secret>;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_http_version 1.1;
    proxy_request_buffering off;
    client_max_body_size 0;
}
```

此例假设 Nginx 直接接收客户端 HTTPS，且使用默认 localhost 证书。自有证书需相应调整 SNI 和信任链。不要将共享密钥发送给浏览器或记录到访问日志。

## 检查、备份与恢复

- `/ping` 只检查存活。`/api/ready` 实际查询初始化表并探测对象存储，成功返回 200，异常返回 503。Compose 每 15 秒检查就绪。进程异常退出后自动重启，仅 unhealthy 不触发 Docker 重启。
- `docker compose logs --tail 100 davora` 查看日志。`docker compose stop` 停止并等待请求排空。`docker compose down` 保留卷，**不要使用 down -v**。迁移失败时先停止重启循环，保留日志和原卷。
- 升级前记下旧镜像摘要或用 `docker image save` 保存本地镜像，同时单独保护 `.env` 与外部证书。停机后备份整个卷。以下示例适用于默认命名卷，使用当前服务镜像中的 tar，归档含私钥。

```sh
umask 077
docker compose stop
docker compose run --rm -T --no-deps --entrypoint tar davora -C /data -cf - . > davora.tar
```

先在隔离副本上验证新版本。源码升级后使用 `docker compose up -d --build --wait`，预构建镜像则下载新版本的同名 Compose 附件，保留原项目名和数据目录，再使用 `docker compose up -d --no-build --wait`。启动自动应用待执行迁移。核对登录、原有设备密码、文件和共享权限。

回退时停止容器，恢复旧代码和旧镜像，用空卷恢复同一时间点的整个归档。下例在原容器已停止且旧镜像已恢复后执行，保留故障卷供排查。宿主绑定目录则把归档恢复至一个全新的目录并修改 `*_DATA`。

```sh
docker volume create davora-restored
docker run --rm -i --entrypoint tar -v davora-restored:/data "$(docker compose config --images)" -C /data -xf - < davora.tar
```

将 Compose 中对应数据卷声明改为 `standalone-data: { external: true, name: davora-restored }`，再启动旧版本。不要让旧版本写入已升级的数据卷。

需要跨模式迁移、校验失败拦截、回退或可移植备份时，可在停止/限制入口后使用仓库中的[迁移工具](migration.md)导出带版本与 SHA-256 校验的归档，再导入全新的目标实例；`node scripts/test-migration-https.mjs` 会在独立临时项目内演练 Standalone ↔ workerd 迁移、备份、恢复与回退。原始卷备份适合同运行时整卷恢复，逻辑归档适合跨模式和版本迁移。

开发者可分别运行 `node scripts/test-management-https.mjs --compose` 和 `node scripts/test-management-https.mjs --compose --workerd` 构建两种镜像，在独立临时项目内测试初始化、认证、WebDAV、并发冲突、断流、定时清理、重建与授权持久化。测试会删除自己的临时卷。
