# Davora

基于 Hono 和 Cloudflare Workers 的 WebDAV 服务。当前版本在 [RYA-2](https://linear.app/ryanzeng/issue/RYA-2/initialize-davora-project) 工程初始化的基础上加入 [RYA-3](https://linear.app/ryanzeng/issue/RYA-3/implement-authentication-and-access-authorization) 身份认证与访问授权。RYA-4 已实现核心 WebDAV 文件与目录操作，RYA-5 完善在线多端一致性与变更历史。Finder 真实读写验收由 RYA-6 跟踪；React Web 管理界面使用相同 HTTPS Origin 接入现有管理 API；RFC 6578 及离线同步尚未实现。

## 本地开发

使用 Node.js 24（CI 版本）和 Bun 1.3.13。在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run db:local
bun run dev
```

打开 Cloudflare CLI 输出的本地 HTTPS 地址（例如 https://127.0.0.1:8787/），首次访问创建管理员；之后登录管理文件。访问 [GET /ping](https://127.0.0.1:8787/ping) 应返回纯文本 `pong`。本地 HTTPS 使用开发证书，只在本机测试环境确认 HTTPS 警告，不要为真实部署忽略证书验证。此接口不查询存储。Cloudflare CLI 在本地模拟 D1（`DB`，元数据）和 R2（`FILES`，文件内容），状态保存在 `.cloudflare/state`，无需生产凭据。

[RYA-20](https://linear.app/ryanzeng/issue/RYA-20) 将开发、构建和发布迁移至项目锁定的 `cf`。首次切换请执行 `bun run db:local` 初始化新环境。旧的 `.wrangler/state` 保留在原处，已有本地账号和文件不会自动导入。回退时恢复迁移前的代码和锁文件，重新安装依赖并使用原本地状态。

| 命令                 | 用途                                                         |
| -------------------- | ------------------------------------------------------------ |
| `bun run check`      | 执行与 CI 一致的格式检查、静态分析、类型检查、测试和构建     |
| `bun run format`     | 使用 Oxfmt 格式化代码                                        |
| `bun run lint`       | 使用 Oxlint 检查代码                                         |
| `bun run typecheck`  | 根据 cloudflare.config.ts 重新生成类型并执行 TypeScript 检查 |
| `bun run test:watch` | 监听测试变化，存储测试使用独立的临时环境                     |
| `bun run build`      | 将 Worker 打包至 .cloudflare/output/v1，不上传               |

## 提交规范

安装依赖时 Husky 会配置 commit-msg 钩子。标题采用 Conventional Commits 格式，例如 `feat(api): add ping endpoint` 或 `chore: initialize Davora`。作用域可省略，支持破坏性变更标记 `!`。

## 发布

[GitHub Actions](.github/workflows/ci.yml) 在 PR 和推送到 main 时执行检查。生产发布需要手动触发，且仅允许 main 通过检查后执行。

1. 在目标 Cloudflare 账户准备 D1 数据库 `davora` 和 R2 桶 `davora-files`。若名称不同，先更新 cloudflare.config.ts。保留本地专用的占位 UUID。
2. 在 GitHub 仓库的 production 环境中设置变量 `CLOUDFLARE_ACCOUNT_ID`、`D1_DATABASE_ID` 和密钥 `CLOUDFLARE_API_TOKEN`。令牌需要具备目标账户的 Worker 部署权限。
3. 在 Actions 中选择 Davora，点击 Run workflow，选择 main。部署脚本会校验数据库 ID，仅向 cf deploy 子进程传入校验后的数据库 ID。

本地可用 `D1_DATABASE_ID=11111111-1111-4111-8111-111111111111 bun run deploy --dry-run` 预演打包。示例 ID 仅用于预演，预演不校验远端资源或访问权限。

## 认证与访问授权（RYA-3）

Davora 的 WebDAV 入口为 /dav/，管理接口位于 /api/admin。认证后的 /dav 请求进入 WebDAV 文件与目录服务。/ping 保持公开。认证请求仅接受 HTTPS；本地验证可使用 HTTPS 的 Cloudflare CLI 或集成测试。

初始化 D1：

    bun run db:local

生产环境须由管理员先创建 D1/R2，并确认数据库 ID 后单独运行迁移；部署脚本不自动迁移。

在本地忽略的 .dev.vars 文件中设置 DAVORA_ADMIN_TOKEN（至少 32 字符的随机秘密，勿提交）；生产使用 Cloudflare 控制台设置同名密钥。管理接口通过 Authorization: Bearer <管理凭据> 认证，不使用 WebDAV app password：

- POST /api/admin/users，JSON: {"username":"alice"}，创建独立用户空间。
- GET /api/admin/users，查询用户；PATCH /api/admin/users/:userId，JSON: {"disabled":true}，禁用账号。
- POST /api/admin/users/:userId/credentials，JSON: {"label":"mac","scope":"/docs","permission":"write"}。仅签发时返回 secret，服务端只保存其 SHA-256 摘要。
- GET /api/admin/users/:userId/credentials，列出非敏感凭据元数据。
- DELETE /api/admin/users/:userId/credentials/:credentialId，撤销单个凭据。

客户端使用用户 username 和签发的 secret 作为 HTTPS Basic 凭据。read 为只读，write 为读写；scope 为相对于独立用户空间的目录路径（例如 /docs，客户端应挂载 /dav/docs/）。manage 是专用的作用域管理凭据，以 Bearer 访问同一用户授权目录下的普通凭据签发、查询及撤销接口，不支持文件访问或创建更高权限的凭据。根管理员令牌只能用于管理接口，不是 WebDAV 文件凭据。不要把凭据放入 URL、日志或仓库。

路径在服务端解码一次，拒绝编码分隔符、非法片段和越权源/目标。WebDAV handler 使用鉴权上下文的 userId 与规范化 resourcePath，与 D1/R2 隔离模型保持一致。当前实现 HTTPS Basic 兼容入口和受限资源规模的 Class 2 锁协议；Digest、生产限流、更多审计和完整客户端验收仍需后续实现。

## 核心 WebDAV 文件管理（RYA-4）

在本地测试数据库应用全部 migration 后使用 HTTPS WebDAV 入口 /dav/。根目录自动初始化；使用根作用域读写 app password 创建子目录。目录作用域凭据只可访问已创建的授权目录。

- 支持 OPTIONS、PROPFIND（Depth 0/1，标准 live properties）、PROPPATCH（displayname 与保留命名空间、属性及混合内容的自定义属性，原子更新）、GET、HEAD、PUT、MKCOL、DELETE、COPY、MOVE、独占写 LOCK/UNLOCK、目录树锁、锁刷新和 owner 元数据。支持 Unicode NFC、空格、Range 单区间以及 HTTP ETag、If-Match、If-None-Match 条件。
- 每个用户有独立资源空间。D1 是目录、稳定资源 ID 和版本的唯一权威；R2 对象使用不可变随机 key。COPY 复用不可变对象，后续 PUT 写新 key，MOVE 不改内容 key。
- PUT 先暂存 R2，再使用 D1 原子批处理检查空间 revision 并发布元数据。已过期的 HTTP 条件（包括并发竞争后重新校验）返回 412；仅其他资源并发变更且请求条件仍成立时返回 409 以提示刷新重试。D1 响应丢失时先查同事务回执，不会删除可能已成功发布的内容。失败的上传及已删除资源的内容在 D1 确认无引用后延期回收。
- 默认 cron 每天 03:00 UTC 检查最多 100 个候选对象；首次确认无引用后至少等待 24 小时再退休并删除，只处理 Davora 自己记录过的 key。退休标记阻止迟到上传被发布；R2 删除失败会在下次重试。生产部署前应先迁移 D1 并核验此定时任务所使用的存储绑定。
- 当前限制：16 MiB 单文件上传（已知长度流式；未知长度有界缓冲）；单层最多 500 条 PROPFIND；每次最多 80 个递归成员；XML 64 KiB、256 节点、16 层；路径最多 2048 字符。拒绝无限深 PROPFIND、部分 PUT，以及尚未支持的锁扩展（如共享写锁）。锁最长 3600 秒。读写设备凭据的 OPTIONS 公布 DAV: 1, 2，以启用支持锁协议的客户端读写挂载；只读凭据公布 DAV: 1。此为受限资源规模的 Class 2 兼容实现，不宣称所有 RFC 条款及所有客户端均已通过完整互操作性认证。
- 自动化使用本地 D1/R2 绑定，覆盖文件 CRUD、跨用户隔离、只读权限、复制/移动、属性、锁、条件请求、失败恢复和垃圾回收。真实回环 HTTPS curl 验证已通过（测试专用自签名证书，仅对回环 curl 禁用校验证书）；原生 macOS mount_webdav 已验证读写凭据获得非只读挂载，且 Finder 自动创建、写入和锁定 macOS 元数据文件。由于测试进程无网络卷访问权限，实际交互式文件新增、编辑、删除等仍由 RYA-6 手动验收。临时信任的开发证书仅用于本地测试，验证后恢复原有信任状态。
- 多端在线一致性和变更历史参见下节；离线同步、RFC 6578 增量同步不在本阶段。

参考：[RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html)、[Cloudflare D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)、[D1 重试](https://developers.cloudflare.com/d1/best-practices/retry-queries/)、[R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)。

## 在线多端同步与数据一致性（RYA-5）

应用新增的 `0003_changes.sql` migration 后，同一用户的多个独立客户端共享一个远端文件空间。普通 WebDAV 客户端（Finder、rclone 等）可以通过刷新 PROPFIND 和 GET 看到已提交的新增、更新、重命名、移动、删除。服务端不实现客户端后台轮询、文件监听或离线双向同步。

- HTTP ETag 是资源的不透明版本。PUT / PROPPATCH / 移动等会更新版本，资源 ID 在 MOVE/重命名时保持稳定。若两设备使用同一个旧 ETag 并发 PUT，使用 `If-Match: "<etag>"` 只有一个能够提交，另一个收到 412（precondition failed）；`If-None-Match: *` 用于仅在目标不存在时新建。条件仍成立但其他资源同时变更时保守返回 409，重新读取后再重试。未携带条件的普通 PUT 不能保证发现客户端离线编辑冲突，请对需要避免覆盖的客户端使用 ETag 条件或适用的锁。
- D1 批处理 CAS 原子发布 R2 内容指针、资源元数据、事务回执与变更记录。失败或抢占的写入不暴露未完成内容，不产生变更记录。D1 超时后在同一查询核对回执和 revision；结果不明确时返回 503，先刷新资源再重试。R2 回收采用延期确认、退休标记和回收代数，迟到上传不能发布且会进入下一轮清理。
- PROPFIND Depth 1 在单条 SQL 中读取目录与直接子项，避免并发 MOVE 后以过期父目录 ID 读取到其他路径。

### Davora 变更历史 API（自有扩展）

为未来的客户端同步、问题排查提供只读 JSON 变更流；标准 WebDAV 客户端无需调用它。通过同一 HTTPS Basic 凭据访问，支持已授权的只读/读写 app password。根管理员和管理凭据不具备文件访问权限。

```http
GET /api/sync/changes?path=%2Fdocs&limit=100
Authorization: Basic <username:app-password (base64)>
```

返回 `changes`（按提交顺序）、`nextCursor`（不透明随机游标或 null）和 `hasMore`。每条事件包含 `resourceId`、`path`、`kind`、`action`、`deleted`、`etag`、`modifiedAt`、`changedAt`。action 为 create、update、delete、move-from、move-to；move-from 和 delete 为旧路径删除标记，move-to 为新路径创建/更新，二者持有同一稳定资源 ID。若 MOVE 跨越授权目录，当前凭据只获得处于授权范围内的事件，不会获知未授权目的/来源路径。COPY 为新 ID。

- `path` 是规范化的用户空间路径（不是 /dav 前缀），默认使用当前凭据的授权目录；`limit` 默认 100，范围 1–200。
- 首次省略 cursor，从 migration 基线和后续历史读取；升级时为当时已存在的资源生成基线 create 记录，不重建之前的历史。后续使用 `?path=%2Fdocs&cursor=<nextCursor>`，保持相同凭据与 path；逐页读取到 hasMore=false，再用最后的 cursor 查询新变化。空页返回原 cursor（首次无事件则为 null）；重复已读取页面不会导致服务端写入。
- 通知事件不是实时文件内容快照，单次事务可能跨历史页；客户端应读完连续页并按需刷新相应资源，不能从旧事件推导已被覆盖的字节内容。不支持/不识别的游标统一 410，越权路径 403；重新从可见资源建立基线。游标不暴露全局序列号或其他空间的活动。当前历史不自动过期，生产前应规划变更日志保留/配额策略。
- 这不是 RFC 6578 `REPORT sync-collection` 或标准 sync-token。标准增量同步、游标过期保留策略和自动离线冲突合并留待后续迭代。Finder 原生读写仍需 [RYA-6](https://linear.app/ryanzeng/issue/RYA-6) 验收。

参考：[RFC 9110 HTTP 条件请求](https://www.rfc-editor.org/rfc/rfc9110.html#name-preconditions)、[RFC 6578 WebDAV Collection Synchronization](https://www.rfc-editor.org/rfc/rfc6578.html)、[Cloudflare D1 重试与写入超时](https://developers.cloudflare.com/d1/best-practices/retry-queries/)。

## 管理后台 API：实例初始化与网页认证（RYA-7）

应用 `0004_accounts.sql` 后，访问 `/api/v1/setup/status` 查询实例初始化状态。首次 `POST /api/v1/setup` 提交用户名和密码，成功返回 201、管理员信息和 HttpOnly 会话 Cookie。与旧版根管理令牌不同，网页登录无需额外初始化密钥。

**部署安全**：首次初始化没有密钥，因此公开网络上的任何人均可能抢先完成初始化。请在受限网络或临时访问限制下完成初始化再开放服务；升级已有数据的实例同样适用。初始化状态为数据库中的永久单例，不会因账号退出、禁用或密码变更而重新开放初始化。旧账号、WebDAV 凭据、资源 ID 和内容保留，未设置账户密码的旧账号不可直接网页登录；后续 RYA-8 提供账户密码设置/重置。用户名碰撞不自动接管旧账号。

所有新用户在创建事务内自动获得独立根目录，旧用户缺失的根也会在迁移时补齐。既有 WebDAV app password 及 `/api/admin` 令牌接口保持兼容，且不能通过旧接口禁用唯一的管理员。

| 方法  | 路径                    | 用途                                                                              |
| ----- | ----------------------- | --------------------------------------------------------------------------------- |
| GET   | `/api/v1/setup/status`  | 返回 `{ "initialized": false }` 或 true                                           |
| POST  | `/api/v1/setup`         | 一次性创建管理员，JSON `{ "username": "ryan", "password": "..." }`                |
| POST  | `/api/v1/auth/login`    | 登录（相同 JSON 结构）                                                            |
| GET   | `/api/v1/auth/me`       | 查询当前账号、角色及菜单能力                                                      |
| PATCH | `/api/v1/auth/password` | JSON `{ "currentPassword": "...", "newPassword": "..." }`，成功后所有现有会话失效 |
| POST  | `/api/v1/auth/logout`   | 撤销当前会话，清除 Cookie                                                         |

新 API 只接受 HTTPS，修改类请求必须有与请求 URL 完全一致的 `Origin`，同源浏览器自动发送；命令行联调须显式添加该头。登录/初始化请求 JSON 受 8 KiB 限制；用户名规则同既有 API，密码至少 12 个字符且最多 256 UTF-8 字节。账户密码采用带随机盐的 scrypt（N=32768、r=8、p=3），与设备凭据完全分离；会话随机 256 位、服务端仅保存 SHA-256 摘要，默认 12 小时过期，Cookie 为 `Secure; HttpOnly; SameSite=Strict`，禁用账号或修改密码会使旧会话失效。登录和初始化具有 D1 分钟窗口的 IP/账号联合尝试限制；生产仍建议配置 Cloudflare 边缘限流及评估 Worker CPU 配额。响应禁止缓存且不返回密码或会话摘要。每天计划任务清理过期会话与旧限流记录。

前端与业务 API 共享同一个账号和角色模型。RYA-8 至 RYA-12 实现用户管理、目录授权、统一资源 REST API、系统状态；React 前端在 RYA-14 至 RYA-17 接入这些接口。部署时使用 Workers Static Assets，同源 Cookie，无需将管理 token 提供给浏览器。

## 管理后台 API：用户管理与设备凭据（RYA-8）

以下接口使用 RYA-7 的网页会话，`/api/v1/admin/*` 仅管理员可以访问。新创建账号固定为普通用户 (`user`)，并在同一写入事务初始化根目录。无需向浏览器提供 `DAVORA_ADMIN_TOKEN`。

| 方法       | 路径（`/api/v1` 前缀）                       | 用途                                                                               |
| ---------- | -------------------------------------------- | ---------------------------------------------------------------------------------- |
| GET        | `/admin/users?limit=50&cursor=...`           | 按用户名分页，返回 `users` / `nextCursor`                                          |
| POST       | `/admin/users`                               | `{ "username": "alice", "password": "..." }` 创建普通用户                          |
| GET        | `/admin/users/:id`                           | 用户详情与角色、创建和禁用时间                                                     |
| PATCH      | `/admin/users/:id`                           | `{ "disabled": true }` 禁用，false 启用，保护最后一名管理员                        |
| POST       | `/admin/users/:id/reset-password`            | `{ "password": "..." }` 重置普通账号密码并使旧会话失效                             |
| GET        | `/credentials`                               | 当前用户的读/写设备凭据元数据                                                      |
| POST       | `/credentials`                               | `{ "scope": "/", "label": "Mac", "permission": "write" }` 在已存在目录签发设备密码 |
| DELETE     | `/credentials/:id`                           | 撤销当前用户的指定设备密码                                                         |
| GET        | `/connection-info?credentialId=...`          | 获取用户名、授权目录、权限和挂载 URL，不返回密码                                   |
| GET / POST | `/admin/users/:id/credentials`               | 管理员查询或签发指定用户读/写凭据                                                  |
| DELETE     | `/admin/users/:id/credentials/:credentialId` | 管理员撤销指定用户凭据                                                             |

签发成功仅一次返回 `credential.secret`，后续列表不包含密钥或其摘要。重置网页账户密码不会更改独立 DAV 密码；账号禁用时网页及 DAV 访问均失败，重新启用后旧网页会话仍不可用，尚未撤销的设备凭据仍有效。个人接口不会签发或管理高权限 `manage` 类型旧凭据。跨用户的目录授权由 RYA-9 继续实现。

## 管理后台 API：全局视图和目录授权（RYA-9）

迁移 `0005_grants.sql` 保留原有 D1 用户空间和 R2 内容，不将不同用户的同名目录合并。管理端逻辑全局根包含各用户的根目录；个人视图只包含自己的根目录和管理员明确授予的其他目录。普通用户默认拥有自己空间的读写权；被授权目录有独立的只读/读写权限。跨账号目录授权使用稳定资源 ID，移动时跟随对应目录，删除后不会自动绑定同路径的新目录。

- `GET /api/v1/resources/roots`：返回当前角色可见的根节点及其权限，普通用户不包含未经授权的空间或祖先目录列表。
- `GET /api/v1/admin/users/:id/grants?limit=50&cursor=...`：分页列出指定用户授权。
- `POST /api/v1/admin/users/:id/grants`：JSON `{ "resourceId": "<directory-id>", "permission": "read" }`，授予其对其他用户目录的权限。
- `PATCH /api/v1/admin/users/:id/grants/:grantId`：更新 read/write 权限。
- `DELETE /api/v1/admin/users/:id/grants/:grantId`：撤销授权。
- 签发 `/api/v1/credentials` 或管理端凭据时可改用 `resourceId` 取代 `scope`，可选择自己或授权范围内已存在的目录；不能超越用户已有权限。新增网页设备凭据绑定稳定目录 ID，连接信息根据当前路径生成；若目录重命名，使用更新后的连接地址重新挂载。

标准 WebDAV 使用设备持有者用户名和设备密码认证，作用域映射到实际所有者的资源空间。授权降级立即限制写入，撤销/删除目标后原凭据不可用；禁止授权凭据移动、删除、覆盖自身根目录。旧版路径级凭据保持兼容。服务端单条资源读取及 CAS 发布事务均复核凭据权限。跨账号授权暂不开放自定义变更历史 `/api/sync/changes`（避免泄露授权前的旧历史）；普通 WebDAV 刷新仍直接看到最新已提交数据。RYA-10 将以同一权限解析器和文件服务实现管理端 CRUD。

## 管理后台 API：统一文件与目录操作（RYA-10）

管理员与普通用户使用同一套 `/api/v1/resources` 端点，由会话角色和目录授权决定可见范围。省略 parentId 时列出逻辑根节点；指定目录的稳定 ID 列出直接子项。管理员路径包含用户空间名，普通用户授权目录的路径相对于授权根显示，不返回其他用户空间或不可见祖先的信息。

| 方法   | 路径（`/api/v1` 前缀）                                                    | 请求及用途                                                                                       |
| ------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| GET    | `/resources?parentId=&limit=50&sort=name&order=asc&cursor=...`            | 根或子目录列表，返回 `directory`、`breadcrumbs`、`items`、`nextCursor`                           |
| GET    | `/resources/categories`                                                   | 当前会话授权范围内四类文件的精确去重数量（`counts`）                                             |
| GET    | `/resources/categories/:category?limit=50&sort=name&order=asc&cursor=...` | 跨可见目录分页返回对应类别的文件；`directory=null`、`breadcrumbs=[]`                             |
| GET    | `/resources/:id`                                                          | 返回 `resource` 元数据                                                                           |
| POST   | `/resources`                                                              | JSON `{ "parentId": "...", "name": "Documents" }`，新建目录                                      |
| PATCH  | `/resources/:id`                                                          | JSON `{ "name": "new-name", "parentId": "...", "overwrite": false }`，重命名或移动，至少改变一项 |
| DELETE | `/resources/:id`                                                          | 删除可写资源，不允许删除根                                                                       |
| POST   | `/resources/:id/copy`                                                     | JSON `{ "parentId": "...", "name": "copy", "overwrite": false }`，复制                           |
| POST   | `/resources/upload?parentId=...&name=...`                                 | 原始请求体上传新文件，不覆盖已有文件                                                             |
| GET    | `/resources/:id/content`                                                  | 下载文件，支持 Range/ETag 条件                                                                   |
| PUT    | `/resources/:id/content`                                                  | 原始请求体覆盖文件，使用当前 ETag                                                                |

资源对象：`id`、`parentId`（根为 null）、`name`、`path`、`kind`、`size`、`contentType`、`createdAt`、`modifiedAt`、`etag`、`permission`。`sort` 支持 `name` / `modifiedAt` / `size`，`order` 为 asc/desc，limit 1–100，分页游标须沿用原目录与排序方式，目录变更后可重新刷新。默认 `overwrite=false`，更新、移动和删除必须提供 `If-Match`（缺失 428、旧版本 412）；新上传使用 `If-None-Match: *`。修改成功沿用原 WebDAV 201/204，前端应刷新列表/详情。只读操作越权返回 403，未授权资源 ID 返回 404。错误为 JSON `{ "error": "..." }`，下载正文除外。

文件分类（RYA-18）支持 `images`、`videos`、`documents`、`other`。优先识别图片、视频与常见文档 MIME（含 PDF、Office、ODF、JSON/XML），不识别的类型再按文件名扩展名（不区分大小写）识别，其余归为 other；文件夹不计入结果。管理员可查看所有空间，普通用户仅查看自己的空间和有效授权目录；同一文件命中多条授权时只计一次，优先写权限、再选最深授权根，路径/权限与单文件详情一致。分类查询和计数都在单条 D1 SQL 中复核会话、角色、授权及文件当前路径，不另建索引缓存、不遍历客户端目录、不读取 R2 内容。游标必须保持类别、排序字段与排序方向不变；计数是查询时刻的精确元数据快照，超大空间可能增加 D1 读取开销。分类是平铺视图，新建和上传请进入具体目录；其余文件操作仍以当前 ID、权限及 ETag 为准。

REST 不另建文件存储层，直接调用相同 WebDAV 核心 handler，复用 D1 CAS、R2、锁、变更历史和垃圾回收。REST 操作同时复核会话、角色、授权根、来源和目的资源 ID/路径；并发移动或撤销不能把旧路径操作应用到新资源。网页修改不会绕过设备锁。移动和复制当前仅支持同一个真实资源空间（跨空间返回 409；不能混合用户所有权/配额）。现有 16 MiB 单文件、80 递归成员限制保持不变。

集成测试覆盖 Unicode 目录、分页、上传/下载/复制/移动/删除、管理员全局访问、普通用户与共享授权、锁和 ETag，以及 REST 与 WebDAV 双向可见性及变更历史。

## 管理后台 API：系统状态、用量、配额与基础审计（RYA-11）

迁移 `0006_system.sql` 为已有资源计算逻辑用量基线，并为后续所有 D1 文件发布、复制、替换及删除事务维护文件数和逻辑字节数。逻辑用量与 R2 实际账单不同（复制复用不可变对象仍分别计入，GC 延期删除的 R2 未引用对象不计入）；跨账号授权写入计入文件所属空间。配额默认 null（不限），配额降低至已有用量以下时仍可读、删除或缩小文件，禁止进一步增加有内容的逻辑字节数。数据库 trigger 按同一 D1 原子提交的净用量变化执行检查及计数更新（覆盖复制可在超配额状态下减少逻辑用量），不依赖 Web 或 DAV 客户端；超过配额返回 507，其他并发请求按现有 CAS/ETag 规则处理。

| 方法  | 路径（`/api/v1` 前缀）             | 用途                                                                                     |
| ----- | ---------------------------------- | ---------------------------------------------------------------------------------------- |
| GET   | `/admin/system/status`             | 管理员查看 D1/R2 健康、用户数及逻辑用量；R2/D1 检查降级时返回 503（会话验证本身依赖 D1） |
| GET   | `/admin/users/:id/usage`           | 指定用户的 `usedBytes`、`fileCount`、`quotaBytes` 和 `remainingBytes`                    |
| PATCH | `/admin/users/:id/quota`           | JSON `{ "quotaBytes": 104857600 }` 或 null，非负整数，按字节                             |
| GET   | `/usage`                           | 当前用户自己的空间用量与配额                                                             |
| GET   | `/admin/audit?limit=50&cursor=...` | 管理员分页查看安全/管理事件，按最新事件倒序                                              |

基础审计仅保存事件类型、主体 ID、受影响用户 ID、可识别的操作者 ID、创建时间；初始化、成功登录和退出含操作者，数据库 trigger 记录的管理变更不推测操作者，故 `actorId` 可为 null。不记录密码、设备密钥、会话令牌、原始 IP、文件内容或 R2 key。升级只记录迁移后的事件，不伪造过去历史。高级审计留存策略、告警和备份恢复仍为后续功能。

## 管理后台 API 契约与验收（RYA-12）

完整的 **37 个管理端 REST 操作**（含 Setup、Auth、Users、Credentials、Grants、Resources、System）见 [OpenAPI 3.1 JSON](docs/openapi.json)。可导入 API 客户端或供后续统一 Web 前端生成接口类型；`x-required-role` 标示所需角色，服务端始终独立验证权限。OpenAPI 路由覆盖测试对照实际 Hono 注册路由，检查操作 ID、认证、Origin、路径参数、响应和 schema 引用；内部错误转换为不含存储细节的 JSON 503。

首次部署/升级先应用 `0001_auth.sql` 至 `0007_lock_owner.sql` 七个迁移。在公开访问之前完成初始化，后续管理端通过同源 HTTPS 会话 Cookie 操作。典型联调顺序（下列 JSON 为示意，请使用实际强密码与返回的 ID；不要提交会话或密码）：

1. `GET /api/v1/setup/status` → `POST /api/v1/setup`，保存 HttpOnly 会话；若已初始化，使用 `POST /api/v1/auth/login`。
2. `POST /api/v1/admin/users`，JSON `{ "username": "alice", "password": "<your strong password>" }`；普通用户用同一登录接口获取自己的会话。
3. `GET /api/v1/resources` 获取根 ID，`POST /api/v1/resources` 创建目录，使用 `GET /api/v1/resources?parentId=...` 浏览下级，`POST /api/v1/resources/upload?parentId=...&name=...` 上传原始字节。
4. 如需授权他人，管理员 `POST /api/v1/admin/users/:id/grants`，使用目标目录稳定 ID 和 read/write 权限。用户在 `/api/v1/credentials` 签发设备密码，然后 `/api/v1/connection-info?credentialId=...` 获得挂载 URL，使用账户用户名与设备密码连接 WebDAV。设备密码仅创建时返回一次。
5. 在网页修改、DAV 客户端读回；反向修改后刷新资源列表。通过 ETag 防覆盖，并在不需要时撤销设备凭据。

命令行联调修改请求必须显式发送同源 `Origin` 头；浏览器正常同源使用 Cookie。独立、可重复的真实本地 HTTPS Worker 全链路测试：

```sh
bun run check
bun run test:https
```

第二个命令在临时目录应用所有迁移、启动仅监听 127.0.0.1 的 HTTPS Cloudflare CLI，使用测试自签证书和合成用户/文件验证初始化、角色、目录授权、REST/DAV 双向写读、并发条件、配额、审计与撤销，退出时停止 Worker 并删除临时存储；不改系统证书信任、不接触云端账户或真实数据。升级测试使用代表性的旧 D1/R2 记录，核验资源 ID、ETag、文件内容、既有 DAV 凭据和用量迁移。

Web 管理页面与后台 API 同源，开发与验收在本地隔离存储环境运行；生产发布仍需手动执行。实际 Finder 挂载读写仍由 RYA-6 验证；当前 16 MiB 上传、80 递归成员限制和同空间移动/复制限制保留，跨账号授权自有变更历史还未开放。回收站、历史版本、搜索、2FA、公开注册、备份及高级告警属于后续阶段。
