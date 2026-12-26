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
git tag -a v0.1.0 -m "Release v0.1.0"
git push origin v0.1.0
```

GitHub Actions（`.github/workflows/release.yml`）会自动校验标签与版本、运行全部检查，通过 `git-cliff` 发布 GitHub Release 并回写更新后的 `CHANGELOG.md` 到 `main`。打标签不会触发 Cloudflare 生产部署；线上部署仍通过 `ci.yml` 手动触发或本地 `bun run deploy` 独立执行。
