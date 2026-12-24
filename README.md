# Davora

基于 Hono 和 Cloudflare Workers 的 WebDAV 服务。当前版本在 [RYA-2](https://linear.app/ryanzeng/issue/RYA-2/initialize-davora-project) 工程初始化的基础上加入 [RYA-3](https://linear.app/ryanzeng/issue/RYA-3/implement-authentication-and-access-authorization) 身份认证与访问授权。RYA-4 开发分支实现核心 WebDAV 文件与目录操作，Finder 读写验收仍待完成。Web 管理界面和增量同步尚未实现。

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

## 认证与访问授权（RYA-3）

Davora 的 WebDAV 入口为 /dav/，管理接口位于 /api/admin。认证后的 /dav 请求进入 WebDAV 文件与目录服务。/ping 保持公开。认证请求仅接受 HTTPS；本地验证可使用 HTTPS 的 Wrangler 或集成测试。

初始化 D1：

    bunx wrangler d1 migrations apply DB --local

生产环境须由管理员先创建 D1/R2，并确认数据库 ID 后单独运行迁移；部署脚本不自动迁移。

在本地忽略的 .dev.vars 文件中设置 DAVORA_ADMIN_TOKEN（至少 32 字符的随机秘密，勿提交）；生产使用 Wrangler secret 或 Cloudflare 控制台设置同名密钥。管理接口通过 Authorization: Bearer <管理凭据> 认证，不使用 WebDAV app password：

- POST /api/admin/users，JSON: {"username":"alice"}，创建独立用户空间。
- GET /api/admin/users，查询用户；PATCH /api/admin/users/:userId，JSON: {"disabled":true}，禁用账号。
- POST /api/admin/users/:userId/credentials，JSON: {"label":"mac","scope":"/docs","permission":"write"}。仅签发时返回 secret，服务端只保存其 SHA-256 摘要。
- GET /api/admin/users/:userId/credentials，列出非敏感凭据元数据。
- DELETE /api/admin/users/:userId/credentials/:credentialId，撤销单个凭据。

客户端使用用户 username 和签发的 secret 作为 HTTPS Basic 凭据。read 为只读，write 为读写；scope 为相对于独立用户空间的目录路径（例如 /docs，客户端应挂载 /dav/docs/）。manage 是专用的作用域管理凭据，以 Bearer 访问同一用户授权目录下的普通凭据签发、查询及撤销接口，不支持文件访问或创建更高权限的凭据。根管理员令牌只能用于管理接口，不是 WebDAV 文件凭据。不要把凭据放入 URL、日志或仓库。

路径在服务端解码一次，拒绝编码分隔符、非法片段和越权源/目标。WebDAV handler 使用鉴权上下文的 userId 与规范化 resourcePath，与 D1/R2 隔离模型保持一致。当前实现 HTTPS Basic 兼容入口，不宣称完整 RFC 4918 Class 1 / Class 2 合规；Digest、生产限流、更多审计和真实客户端验收仍需后续实现。

## 核心 WebDAV 文件管理（RYA-4）

在本地测试数据库应用全部 migration 后使用 HTTPS WebDAV 入口 /dav/。根目录自动初始化；使用根作用域读写 app password 创建子目录。目录作用域凭据只可访问已创建的授权目录。

- 支持 OPTIONS、PROPFIND（Depth 0/1，标准 live properties）、PROPPATCH（displayname 与纯文本自定义属性，原子更新）、GET、HEAD、PUT、MKCOL、DELETE、COPY、MOVE、基础独占写 LOCK/UNLOCK 与锁刷新。支持 Unicode NFC、空格、Range 单区间以及 HTTP ETag、If-Match、If-None-Match 条件。
- 每个用户有独立资源空间。D1 是目录、稳定资源 ID 和版本的唯一权威；R2 对象使用不可变随机 key。COPY 复用不可变对象，后续 PUT 写新 key，MOVE 不改内容 key。
- PUT 先暂存 R2，再使用 D1 原子批处理检查空间 revision 并发布元数据。并发变更返回 409，已过期的 HTTP 条件返回 412。D1 响应丢失时先查同事务回执，不会删除可能已成功发布的内容。失败的上传及已删除资源的内容在 D1 确认无引用后延期回收。
- 默认 cron 每天 03:00 UTC 检查最多 100 个候选对象；首次确认无引用后至少等待 24 小时再退休并删除，只处理 Davora 自己记录过的 key。退休标记阻止迟到上传被发布；R2 删除失败会在下次重试。生产部署前应先迁移 D1 并核验此定时任务所使用的存储绑定。
- 当前限制：16 MiB 单文件上传（已知长度流式；未知长度有界缓冲）；单层最多 500 条 PROPFIND；每次最多 80 个递归成员；XML 64 KiB、256 节点、16 层；路径最多 2048 字符。拒绝无限深 PROPFIND、部分 PUT、结构化 dead properties，以及尚未支持的锁扩展。锁最长 3600 秒。未宣称完整 RFC 4918 Class 1/2 合规，OPTIONS 暂不公布 Class 2。
- 自动化使用本地 D1/R2 绑定，覆盖文件 CRUD、跨用户隔离、只读权限、复制/移动、属性、锁、条件请求、失败恢复和垃圾回收。真实回环 HTTPS curl 验证已通过（测试专用自签名证书，仅对回环 curl 禁用校验证书）；实际 macOS 原生挂载未成功，本地证书未受信且 mount_webdav 返回 22，未修改系统证书信任。Finder 读写不可视为通过。需在受信 HTTPS 测试端点进一步验证 Finder 的挂载、浏览、上传、原地编辑/保存/重开、重命名、删除以及锁协议兼容。
- 多端变更一致性、精确并发冲突语义及变更记录由 RYA-5 完善；离线同步、RFC 6578 增量同步不在本阶段。

参考：[RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html)、[Cloudflare D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)、[D1 重试](https://developers.cloudflare.com/d1/best-practices/retry-queries/)、[R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)。
