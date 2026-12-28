# 本地开发

使用 Node.js 24（至少 24.11，CI 固定 24 主版本）、Bun 1.3.13 和锁定的 cf 1.4.0。根目录和 web 各有一份 bun.lock。可从空目录开始。

```sh
git clone https://github.com/ryanzen9/Davora.git
cd Davora
bun install --frozen-lockfile
bun run db:local
bun run dev
```

打开终端打印的 `https://127.0.0.1:8787/`，确认是本地开发证书后创建临时管理员。仅在回环测试中接受自签名证书。`/ping` 应返回 `pong`，它不测试存储。开发命令构建 web/dist 并通过 cf dev 提供同源 HTTPS。前端改动后重新构建并刷新。默认模拟数据位于 `.cloudflare/state`。新增迁移后重跑 `bun run db:local`，无需云端密钥。

并行开发把 worktree 放在仓库根的 `/workspace/` 下，例如 `git worktree add -b fix/example workspace/example main`。在新工作树里安装依赖，使用不同的 `DAVORA_PORT`。同一工作树只启动一个 Vite 实例。如需隔离数据，迁移和服务必须指定同一路径。

```sh
state=$(mktemp -d)
bun run db:local --persist-to "$state"
DAVORA_STATE="$state" DAVORA_PORT=8796 bun run dev
```

## 检查

从根目录运行。HTTPS 测试会自行启动服务，先关闭当前工作树的开发服务。

```sh
bun run check
(cd web && bun run check)
bun run test:https
bun run deploy --dry-run
```

- `bun run check` 构建前端，检查格式、lint、Worker 类型、独立测试和 Worker 构建。`bun run test` 或 `bun run test:watch` 可单独运行测试。`bun run format` 会写入文件。
- `bun run test:https` 使用临时 D1/R2 和合成数据，验证初始化、登录、权限、上传、下载和 DAV 互通。`bun run build` 只构建，产物在 `.cloudflare/output/v1`。预演不修改云端账户。
- 管理接口变更时更新 [OpenAPI](openapi.json)，在 web 目录运行 `bun run generate:api`，提交生成结果。不要手改 schema.d.ts。前端检查包含契约漂移检测、类型、测试和构建。
- 使用 Conventional Commits，例如 `fix(dav): retain file identity on move`。严禁提交本地证书、令牌、账号或用户文件。远端流程见[部署指南](deployment.md)。

## 三模式 HTTPS 回归

安装 Docker 和 Compose 后运行 `bun run test:matrix`。命令依次运行下表中的三个环境，任一步失败即返回非零状态。每次使用新的回环端口、合成账号和临时存储，在同一份测试数据上重启服务，再检查持久化。Compose 会重新构建本地测试镜像，结束后删除本轮项目的卷。

| 环境                    | 单独运行                                                     | 重启方式                           |
| ----------------------- | ------------------------------------------------------------ | ---------------------------------- |
| 本地 Cloudflare Workers | `bun run test:https`                                         | 重新启动 cf dev，复用临时 D1 和 R2 |
| Standalone              | `node scripts/test-management-https.mjs --compose`           | 重建容器，复用 SQLite 与文件卷     |
| workerd                 | `node scripts/test-management-https.mjs --compose --workerd` | 重建容器，复用本地 D1 与 R2 卷     |

三种环境使用相同的 HTTPS 断言。除登录、授权、配额及审计外，还会在 WebDAV 复制前取得同步游标，移动并删除副本，重启后验证增量事件、资源 ID 和重复读取；同时覆盖条件写并发冲突（一个成功、一个 412）、客户端断流保留旧文件、共享定时清理入口（对象观察/退休与过期会话清理）、权限撤销和预览。预览使用重启前的 ETag，检查 Range、过期版本及未授权读取。CI 分别在 Davora 和 Distribution tests 中执行这些检查。

迁移与基准工具：

- `node --test test/migration.test.ts test/benchmark.test.ts`：版本化归档、Standalone 与 Workers 运行时互迁、中断续传/重启、校验失败阻止切换、取消清理与维护入口；基准脚本的小流量自测。
- `node scripts/test-migration-https.mjs`：在两套本地 Compose 镜像之间演练 Standalone ↔ workerd 迁移、目标备份、恢复与回退（需先由 `test-management-https.mjs --compose*` 构建镜像；也可设置镜像环境变量）。
- `node scripts/benchmark.ts --url ... --user ... --profile loopback|lan|public --container ... --output report.json`：同一客户端测量列目录延迟、大文件吞吐和峰值内存。具体实测结果、故障注入映射与已知限制见[验证记录](validation.md)。

此处的 Cloudflare 测试仅使用本地运行时。真实云端、Finder 原生挂载和公网链路需要在部署环境单独执行并记录；详见[验证记录](validation.md)。

## Standalone

Standalone 模式可在构建前端后直接使用 Node.js 启动（支持分卷目录与 HTTPS 证书）：

```sh
bun run web:build
DAVORA_DB_PATH=./data/database/davora.sqlite \
DAVORA_FILES_DIR=./data/files \
DAVORA_TLS_CERT=/path/to/cert.pem \
DAVORA_TLS_KEY=/path/to/key.pem \
bun run start
```

默认监听 `127.0.0.1:8787`，可通过 `DAVORA_HOST` 和 `DAVORA_PORT` 修改。若由反向代理终止 TLS，仅在后端端口只允许受控代理访问、代理覆盖客户端传入的 `X-Forwarded-Proto`、`X-Forwarded-Host` 和 `X-Forwarded-For` 时开启 `DAVORA_TRUST_PROXY=1`。

每个实例应独占数据库、对象目录和临时目录。临时目录默认为对象目录下的 `.tmp`，可通过 `DAVORA_TEMP_DIR` 修改。跨卷上传需要在目标卷暂存副本。请将这些私有路径放在静态目录（默认 `web/dist`）之外。

workerd 自托管（Beta）使用同一份 Worker 构建产物。运行 `bun run test:workerd` 可验证真实 HTTPS、D1、R2 和重启持久化。配置及恢复流程见 [workerd 自托管指南](workerd.md)。

## 发布

确认根目录 `package.json` 中的 `version` 与待发布版本一致且已合入 `main` 后，对 `main` 推送语义化版本标签：

```sh
version=$(node -p "require('./package.json').version")
git tag -a "v$version" -m "Release v$version"
git push origin "v$version"
```

GitHub Actions（`.github/workflows/release.yml`）会自动校验标签与版本、运行全部检查，通过 `git-cliff` 发布 GitHub Release 并回写更新后的 `CHANGELOG.md` 到 `main`。打标签不会触发 Cloudflare 生产部署；线上部署仍通过 `ci.yml` 手动触发或本地 `bun run deploy` 独立执行。

### 分发镜像与 Linux 原生包

PR 的 Distribution tests 在 Linux amd64 和 arm64 runner 上分别构建并运行两种 Compose 测试，随后从已测试的 Standalone 镜像提取应用、Node 二进制及许可证，验证原生安装与 HTTPS 就绪。PR 没有发布权限。

推送符合上方要求的版本标签后，Release 工作流在检查通过后加载同一次运行的镜像归档，推送 GHCR，并将两个架构合成为同一版本。发布附件包含原生包、内嵌两份 SHA-256 的 install.sh、按镜像摘要固定的两份 Compose 文件。正式版完成后更新 Standalone 的 latest 和 workerd 的 beta。预发布版本仅使用版本号。此流程不部署 Cloudflare。

首次发布后，维护者需要在 GitHub Packages 确认 davora-standalone 和 davora-workerd 均已公开，并用未登录的 Docker 客户端验证拉取。不要在此之前宣称匿名拉取已可用。GitHub Release 的安装脚本默认安装在 ~/.local/share/davora，设置 DAVORA_HOME 可更改位置，DAVORA_PORT 可更改端口。固定版本可使用 releases/download/vX.Y.Z/install.sh 地址。
