# 部署达坞 Davora

[English](deployment.en.md) · [使用指南](usage.md) · [本地开发](development.md)

每个实例需要一个 Worker、一个 D1 数据库（`DB`）和一个私有 R2 桶（`FILES`）。登录自己的 Cloudflare 账户，先启用 R2，检查 Workers CPU、D1 读写、R2 存储和请求的[用量与价格](https://developers.cloudflare.com/workers/platform/pricing/)。不需要 VM 或 Docker。

## 先保护入口

**未初始化时，第一位成功提交表单的人将成为管理员。** 没有一次性密钥。旧实例首次升级到支持网页登录的版本也要检查初始化状态。

1. 推荐使用自己 Cloudflare 区域内未占用的专用域名。在 Zero Trust 的 Access 应用中为整个主机添加自托管应用，仅允许管理员身份。先检查策略，避免已有旁路规则。脚本要求显式确认域名，关闭 workers.dev 和预览 URL。不要把其他站点的域名交给部署脚本。
2. 只使用 `https://<worker>.<subdomain>.workers.dev` 时，先确认目标账户已启用子域，并能在发布前[限制访问](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)。若按钮或控制台无法提前限制，改用受保护的自定义域名。不要先公开再补保护。
3. 上线后用未授权浏览器确认首页和 `/api/v1/setup/status` 被拦截，再用获准身份创建管理员。检查状态为 `{"initialized":true}`，退出再登录。确认备用域名没有绕过限制。随后再决定开放范围。Finder 通常不能完成浏览器 Access 登录，可按需单独放行 `/dav/*`，保留 Davora 自身认证。不要公开 R2。

## 从 GitHub 开始

[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/ryanzen9/Davora) 需要连接 GitHub，选择自己的账号、仓库和唯一 Worker 名。**需要自定义命令**。[官方 cf 默认值](https://developers.cloudflare.com/workers/platform/deploy-buttons/#repositories-that-use-cf) 会跳过前端安装和迁移，本项目会中止未指定目标的生产构建。仅在目标分支包含这些脚本时使用。

- 仓库根目录为构建目录。使用 Node 24、Bun 1.3.13，构建命令 `bun install --frozen-lockfile && bun run build`。
- 部署命令首次用 `bun run deploy --create`，之后改为 `bun run deploy`。下方环境变量必须在部署阶段可用。不要同时启用默认资源预配和脚本创建。若已创建资源，按现有实例配置。若向导不允许覆盖命令、配置权限或预先保护入口，停止并走 CLI。
- 部署脚本会再次从锁文件构建，以确保验证和上传的是同一实例的产物。仅允许受信任的生产分支使用部署密钥，关闭不需要的自动部署和预览。

## CLI 与环境变量

在仓库根目录执行。先安装依赖。预演只验证本地打包和 cf 上传参数，不查询账户、不创建资源、不执行远端迁移。

```sh
bun install --frozen-lockfile
bun run deploy --dry-run
```

通过 CI 密钥库或当前终端安全注入 `CLOUDFLARE_API_TOKEN`。令牌仅限目标账户的 Workers Scripts、D1、Workers R2 Storage 读写及所需账户读取权限。自定义域名还需相应区域读取及 Workers Routes 编辑权限。按[官方 CI 指引](https://developers.cloudflare.com/cf/ci/)核对，不使用全局密钥。不要将密钥写入命令历史、仓库或前端变量。

本地也可运行 `bunx cf auth login`，取消设置 `CLOUDFLARE_API_TOKEN`，再设置 `DAVORA_USE_CF_LOGIN=1`。脚本会校验登录状态和目标账户。若要让自动探测通过 Access，请为目标主机单独配置 Service Auth 策略，安全注入短期服务凭据 `DAVORA_ACCESS_ID` 和 `DAVORA_ACCESS_SECRET`。这两个值只用于访问已确认的目标源，请先核对域名。

```sh
export CLOUDFLARE_ACCOUNT_ID='<目标账户的 32 位十六进制 ID>'
export DAVORA_WORKER='my-davora'
export DAVORA_ORIGIN='https://files.example.org'
export DAVORA_CUSTOM_DOMAIN='files.example.org'
# 确认域名、账户、访问限制和新资源名称后，才执行远端操作
bun run deploy --create
```

- 使用 workers.dev 时取消 `DAVORA_CUSTOM_DOMAIN`，`DAVORA_ORIGIN` 填实际 Worker HTTPS 源，不带路径或尾斜线。自定义域名会由 cf 绑定，请保持两个变量对应。
- D1 名默认等于 Worker 名，桶名默认追加 `-files`。可设置 `DAVORA_DB_NAME`、`DAVORA_BUCKET`。名称限 3–63 个小写字母、数字或中划线，首尾不能为中划线。每个实例独享一对资源。
- 使用已有资源时，指定真实 `D1_DATABASE_ID`（UUID）、匹配的库名和私有桶名，执行 `bun run deploy`。已有 Worker 必须有单一活动版本，且 DB、FILES 匹配。未指定 UUID 时从活动版本读取。首次配置中断时先核对已建资源，补齐缺失项并显式绑定，切勿删除重建或猜测同名资源。未部署的空 Worker 若无法读取活动版本，请换用全新 Worker 名。
- 脚本验证目标及 R2 公共域名状态，重建并检查绑定，执行 `cf d1 migrations apply <UUID>` 和 `list`，按序应用 `migrations/` 内 0001–0009 及之后待执行 SQL。确认无待执行项才发布。权限、绑定或迁移报错时先修复原因，已完成的迁移可能已生效。
- 发布后依次检查 `/ping` 返回 `pong`、`/api/v1/setup/status` 返回布尔状态、首页含应用入口。若 Access 拦截自动探测或 DNS 尚未生效，脚本会在发布后报错，并不会回滚。保持保护，在获准浏览器中手动验证以上三项。再上传并下载测试文件，用独立 WebDAV 凭据核对字节。独立 workers.dev 实例已验证 CLI 首次部署、Access 服务凭据和重复部署后的数据保留。按钮向导尚未端到端验证。

## 升级与恢复

1. 记录当前提交、绑定、域名、访问策略及迁移状态。暂停写入和定时回收，导出一致时间点的 D1（含迁移表）及完整 R2 对象与元数据，保留原始 key；或使用[迁移工具](migration.md)从受限入口导出带版本、逐对象 SHA-256 校验的归档（`node scripts/migrate.ts export ...`）。两种备份都应加密隔离保存，并在独立实例验证恢复。仅备份 D1 无法恢复文件内容。
2. 检查新 SQL 与旧代码兼容性。使用相同配置运行 `bun run deploy`。核对原有用户、文件下载、目录授权和 WebDAV 读取，复查每天 03:00 UTC 定时任务。不要修改已应用的 SQL。
3. 失败时停止写入。仅在数据库兼容时回退 Worker。否则把配套备份恢复到独立 D1 和私有 R2，用新 Worker 名与显式 UUID 部署匹配提交，在受限入口验证后再切流量；也可把归档导入全新的自托管或 Workers 实例并核验后再切换。保留旧资源，考虑撤销备份中仍有效的凭据。Davora 不提供自动备份。跨模式切换步骤和已知限制见[迁移、备份与恢复](migration.md)。

## GitHub Actions

在 `production` 环境设置同名变量，将 API token 存为 Secret。推荐固定 D1 UUID。先通过 CLI 完成资源创建。仅从 main 手动运行 Davora 工作流，两个检查任务通过后才部署。PR 和 push 只运行检查。不要让 Workers Builds 和 Actions 同时向同一个实例发布。
