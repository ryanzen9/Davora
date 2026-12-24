# Davora

基于 Hono 和 Cloudflare Workers 的 WebDAV 服务。当前版本完成 [RYA-2](https://linear.app/ryanzeng/issue/RYA-2/initialize-davora-project) 工程初始化，仅提供存活检查。WebDAV 协议、认证、业务表和管理后台尚未实现。

## 本地开发

使用 Node.js 24（CI 版本）和 Bun 1.3.13。在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run cf-typegen
bun run dev
```

访问 [GET /ping](http://localhost:8787/ping) 应返回纯文本 `pong`。此接口不查询存储。Wrangler 在本地模拟 D1（`DB`，元数据）和 R2（`FILES`，文件内容），状态保存在 `.wrangler/state`，无需生产凭据。

| 命令                 | 用途                                                     |
| -------------------- | -------------------------------------------------------- |
| `bun run check`      | 执行与 CI 一致的格式检查、静态分析、类型检查、测试和构建 |
| `bun run format`     | 使用 Oxfmt 格式化代码                                    |
| `bun run lint`       | 使用 Oxlint 检查代码                                     |
| `bun run typecheck`  | 根据 wrangler.json 重新生成类型并执行 TypeScript 检查    |
| `bun run test:watch` | 监听测试变化，存储测试使用独立的临时环境                 |
| `bun run build`      | 将 Worker 打包至 dist，不上传                            |

## 提交规范

安装依赖时 Husky 会配置 commit-msg 钩子。标题采用 Conventional Commits 格式，例如 `feat(api): add ping endpoint` 或 `chore: initialize Davora`。作用域可省略，支持破坏性变更标记 `!`。

## 发布

[GitHub Actions](.github/workflows/ci.yml) 在 PR 和推送到 main 时执行检查。生产发布需要手动触发，且仅允许 main 通过检查后执行。

1. 在目标 Cloudflare 账户准备 D1 数据库 `davora` 和 R2 桶 `davora-files`。若名称不同，先更新 wrangler.json。保留全零的本地数据库 ID。
2. 在 GitHub 仓库的 production 环境中设置变量 `CLOUDFLARE_ACCOUNT_ID`、`D1_DATABASE_ID` 和密钥 `CLOUDFLARE_API_TOKEN`。令牌需要具备目标账户的 Worker 部署权限。
3. 在 Actions 中选择 Davora，点击 Run workflow，选择 main。部署脚本会校验数据库 ID，写入临时配置并在执行结束后删除。

本地可用 `D1_DATABASE_ID=11111111-1111-4111-8111-111111111111 bun run deploy --dry-run` 预演打包。示例 ID 仅用于预演，预演不校验远端资源或访问权限。
