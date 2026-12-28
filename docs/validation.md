# 验证记录、测试矩阵与已知限制

[English](validation.en.md) · [迁移、备份与恢复](migration.md) · [部署指南](deployment.md) · [本地开发](development.md)

本页记录 RYA-50 阶段 6 的验收证据：三模式回归矩阵、故障注入、迁移/回退演练、备份恢复记录、性能基准与已知限制。运行日期为 **2026-12-28**；除非另行注明，环境为 macOS 27.3.0 arm64、Node.js v26.8.2（项目支持 Node 22/24/26，CI 使用 Node 24）、Bun 1.3.13、Docker Engine 29.8.2。性能 JSON 原始报告保存在 [`docs/benchmarks/`](benchmarks/)。

## 1. 三模式回归矩阵

同一套 HTTPS 断言在三个隔离环境运行，使用相同样例数据、接口和预期结果；每次重启复用原数据并验证持久化。

| 验收项                    | 本地 Cloudflare Workers (`node scripts/test-management-https.mjs`) | Standalone Compose (`--compose`) | workerd Compose (`--compose --workerd`) | 说明 / 差异                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------ | -------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 初始化、登录、会话撤销    | ✅                                                                 | ✅                               | ✅                                      | 首次设置、重复设置 409、伪造代理头 403、登录/退出、撤销会话                                                                                                                             |
| 角色与权限                | ✅                                                                 | ✅                               | ✅                                      | 普通用户访问管理接口 403；授权只读/撤销；越权预览 404                                                                                                                                   |
| Web / OpenAPI REST        | ✅                                                                 | ✅                               | ✅                                      | 前端 SPA 路由、未知 API 不回落 HTML、管理/文件接口、错误与 ETag；OpenAPI 契约测试在单测中                                                                                               |
| WebDAV 与 Finder 风格操作 | ✅                                                                 | ✅                               | ✅                                      | PROPFIND、PUT、COPY、MOVE、LOCK/UNLOCK、owner XML、Depth/Timeout、条件请求；Finder 原生挂载见下方说明                                                                                   |
| 权限、凭据与授权          | ✅                                                                 | ✅                               | ✅                                      | 设备密码、只读/降权、跨源 Destination 拒绝、授权隔离与撤销                                                                                                                              |
| 配额                      | ✅                                                                 | ✅                               | ✅                                      | DAV 与 REST 超额均返回 507，逻辑用量统计正确                                                                                                                                            |
| 审计                      | ✅                                                                 | ✅                               | ✅                                      | 管理审计包含操作事件保留                                                                                                                                                                |
| 预览                      | ✅                                                                 | ✅                               | ✅                                      | PNG 分段 Range、ETag 固定、过期版本 412、越权 404、文本预览 415 拒绝                                                                                                                    |
| 变更游标与增量同步        | ✅                                                                 | ✅                               | ✅                                      | COPY/MOVE/DELETE 后增量事件、稳定资源 ID、重启后游标继续有效且重复读取为空页                                                                                                            |
| 并发冲突                  | ✅                                                                 | ✅                               | ✅                                      | 同一 ETag 并发覆盖恰好一个成功、一个 412，胜者字节完整                                                                                                                                  |
| 客户端断流                | ✅                                                                 | ✅                               | ✅                                      | 中途销毁 4 MiB 上传，旧文件 ETag 与字节保持不变                                                                                                                                         |
| 暂停写入 / 冻结           | ✅                                                                 | ✅                               | ✅                                      | 迁移相关测试覆盖 423、冻结持久化与解除（见第 3 节）                                                                                                                                     |
| 共享定时清理入口          | ✅                                                                 | ✅                               | ✅                                      | 通过 `POST /api/v1/admin/system/maintenance` 与定时任务共用的 `runMaintenance`，两次推进时间完成观察/退休并删除对象，同时清理过期会话与限流记录；另在单测/绑定测试中验证 scheduled 入口 |
| 重启持久化与隔离          | ✅                                                                 | ✅                               | ✅                                      | 重启后文件、Range、游标、预览、授权、公开分享与撤销状态保持；单元/集成测试另验证故障后重启和越权读取 404                                                                                |

**矩阵命令结果**

- `bun run test`：**108/108 通过**（原 97 项 + 新增迁移 9 项、故障注入 1 项、基准自测 1 项）。
- `cd web && bun run check`：API 契约检查、类型检查、前端测试（66/66）与构建全部通过。
- `node scripts/test-management-https.mjs`：`PASS: nine migrations; ... concurrent conflict, interrupted upload, scheduled cleanup ...`。
- `node scripts/test-management-https.mjs --workerd`：PASS（含本地 workerd 迁移/绑定测试；测试用 `http=127.0.0.1:0` 临时监听，避免与开发服务器默认端口冲突）。
- `node scripts/test-management-https.mjs --compose`：PASS。
- `node scripts/test-management-https.mjs --compose --workerd`：PASS。
- workerd 绑定路径另由单测 `workerd.test.mjs` / `storage-contract.test.ts` 覆盖。

### 差异与未自动化项（不是跳过）

| 项目                          | 状态与原因                                                                          | 已做的替代验证                                                                                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Finder 原生挂载               | 需要客户端信任自签名证书并操作 macOS Finder，无法在无头 CI 自动化；本次未更改钥匙串 | 协议层覆盖 Finder 使用的 LOCK/UNLOCK owner XML、COPY/MOVE、ETag/If 头、Range；[使用指南](usage.md) 记录过本地 macOS 原生挂载的手工验证；Compose 文档给出信任证书步骤                       |
| 真实 Cloudflare 云端与 Access | 本次环境没有用户云端部署与 Access 凭据，未向真实账户执行付费/生产变更               | 本地 Workers 运行时使用真实 D1/R2 绑定，经 HTTPS 桥和同一 CLI 完成双向导出/导入；Access 场景通过 `CF_ACCESS_CLIENT_ID/SECRET` 或 `--header` 支持，需在部署后按[迁移文档](migration.md)实测 |
| 03:00 UTC 墙钟调度            | 测试不等待真实定时时刻；Compose 容器内无法直接注入假时钟                            | 调度入口与管理员维护入口共用 `runMaintenance`；在本地 Workers 绑定测试中验证 scheduled 调度，在三模式 HTTPS 矩阵中通过共享入口验证观察/退休两阶段、对象删除与会话清理                      |
| 真实公网链路性能              | 未在公网部署环境执行；用本机 TCP 代理注入延迟/带宽模拟公网条件并明确标注            | 见第 5 节；部署公网实例后需用同一基准脚本补跑真实公网记录                                                                                                                                  |

## 2. 故障注入与重启验证

| 故障类别                  | 测试位置与用例                                                                                                                              | 结果                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 并发冲突                  | `test/dav.test.ts`、`test/resources.test.ts`、`test/standalone-streaming.test.ts`、`test/fault-injection.test.ts`、三模式 HTTPS 脚本        | 条件写冲突返回 412/409，胜者完整，无临时文件残留                                                                                                                                                                                                       |
| 锁                        | `test/dav.test.ts`（Class 2、目录树锁、owner XML、刷新/解锁）、`test/upload-limits.test.ts`、`test/fault-injection.test.ts`、三模式脚本     | 未提交锁令牌返回 423，`If` 不匹配 412，解锁后可写；迁移后锁保持并可解锁                                                                                                                                                                                |
| 超配额                    | `test/upload-limits.test.ts`、`test/standalone-streaming.test.ts`、`test/resources.test.ts`、三模式脚本、`test/fault-injection.test.ts`     | 已知/未知长度、REST/DAV、并发逻辑配额均返回 507；旧版本保留，用量一致                                                                                                                                                                                  |
| 断流                      | `test/standalone-streaming.test.ts`（客户端最速断开）、`test/upload-limits.test.ts`（提前取消）、三模式脚本、`test/fault-injection.test.ts` | 已提交文件字节与 ETag 不变，临时文件清理，重启后仍完整                                                                                                                                                                                                 |
| 存储失败                  | `test/standalone-streaming.test.ts`（写入钩子注入 `ENOSPC`）、`test/fault-injection.test.ts`、`test/migration.test.ts`（导入存储失败）      | 返回 507/503 可重试错误，旧内容保留，临时文件清理，重启后无丢失                                                                                                                                                                                        |
| 迁移中断与重试            | `test/migration.test.ts`「interrupted import resumes after storage failure and restart...」                                                 | 失败后目标冻结且元数据未变；重启后会话/冻结仍在；同一命令跳过已完成对象续传并最终校验提交                                                                                                                                                              |
| 校验失败阻止切换          | `test/migration.test.ts`「checksum and stored-object failures block cutover...」                                                            | 上传校验失败 422 不记录进度；存储对象被破坏后 finalize 422 且目标元数据不变；失败对象重新上传后可提交；cancel 清理对象并解除冻结                                                                                                                       |
| 迁移提交原子性            | `migrations/0009_migration_state.sql` 校验触发器、迁移/Worker/Compose 测试                                                                  | 任一用户/资源/文件数/总字节/变更历史/用量/根目录不一致会使整个事务回滚；成功后冻结与会话原子清除                                                                                                                                                       |
| 重启后无丢失与越权        | `test/fault-injection.test.ts`、`test/migration.test.ts`、`test/standalone-server.test.ts`、三模式脚本                                      | 重启后已提交字节、ETag、资源 ID、游标与授权保持；其他用户读取返回 404，撤销后不可见                                                                                                                                                                    |
| 冻结与在途写入 / 原子前检 | `test/migration.test.ts`「database freeze triggers fence in-flight mutations...」「checksum and stored-object failures...」                 | SQLite/D1 触发器在冻结期间拒绝 users/credentials/grants/spaces/usage/resources/uploads/locks/commits/shares/setup 的写入，Store.commit 映射为 423 且修订号不变；目标预检、冻结与会话创建同一事务，已有数据目标返回 `409 target_not_empty` 且不留下冻结 |

## 3. 迁移、备份与回退演练记录

| 演练                            | 命令 / 测试                                                                                              | 样例与核验结果                                                                                                                                                                                                                                                                                                                                                | 结果 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Standalone → Standalone         | `test/migration.test.ts`「migrates a populated Standalone instance...」                                  | 3 用户、5 文件（含 0 字节文件）、95 字节、4 对象。核对用户/密码登录、稳定根目录/目录/文件 ID、对象字节校验（含空文件）、公开分享 ID、授权、绑定授权的只读设备凭据写入 403、已撤销凭据 401、悬空凭据作用域保持非激活、锁/owner XML 解锁、配额 507、审计事件、变更游标继续有效、预览；导出后源端恢复可写且数据不变；目标预先初始化管理员被替换且旧会话/密码失效 | ✅   |
| Workers 本地运行时 ↔ Standalone | `test/migration.test.ts`「migrates across Cloudflare Worker D1/R2 and Standalone in both directions...」 | 3 用户、3 文件（含 0 字节文件）、43 字节、3 对象，经真实 HTTPS 桥调用同一 CLI 双向迁移；核对稳定 ID、字节 SHA-256（含空文件）、公开分享、授权设备凭据只读策略、非管理员调用迁移接口 403                                                                                                                                                                       | ✅   |
| 认证头转发                      | `test/migration.test.ts`「migration CLI forwards Cloudflare Access environment and --header...」         | 受保护代理同时校验 `CF_ACCESS_CLIENT_ID/SECRET` 与重复 `--header` 后才允许登录/状态请求；未配置头被 403 拒绝，配置后登录与状态请求均携带全部头                                                                                                                                                                                                                | ✅   |
| Standalone ↔ workerd Compose    | `node scripts/test-migration-https.mjs`                                                                  | 3 用户、4 文件、99 字节、3 对象。Standalone 导出 → workerd 导入并逐项核验 → workerd 再导出 → 全新 Standalone 导入核验 → 使用原始归档恢复到全新实例完成回退；每步核对用户、配额、授权、设备凭据、稳定资源 ID、对象引用/校验和、文件数、总字节、审计与写入恢复                                                                                                  | ✅   |
| 目标备份与恢复                  | 上述 CLI `import --backup ...` + `verify`                                                                | 导入前自动导出目标 scaffold 归档并用 `verify` 校验；跨 Compose 演练生成 3 份目标备份归档；回退演练将原始归档恢复到全新实例后数据与策略一致                                                                                                                                                                                                                    | ✅   |
| 归档本地校验                    | `node scripts/migrate.ts verify --input ...`                                                             | 清单版本、元数据预检、对象大小和 SHA-256 逐项检查；损坏归档/对象被拒绝                                                                                                                                                                                                                                                                                        | ✅   |
| 中断续传与取消                  | `test/migration.test.ts` 中断/取消用例                                                                   | 存储失败 + 目标重启后续传成功；校验失败/对象损坏阻止提交；cancel 删除已上传对象并解除冻结，目标 scaffold 仍可写                                                                                                                                                                                                                                               | ✅   |

原始卷备份/恢复（同运行时整卷恢复）的步骤仍在 [Compose 指南](compose.md) 与 [workerd 指南](workerd.md) 中；逻辑归档用于跨模式/可移植备份与恢复。两者都建议 `umask 077`、加密保存并在隔离实例验证，归档包含密码哈希和设备凭据摘要。

## 4. 性能基准记录

同一基准客户端脚本 `scripts/benchmark.ts`、同一工作负载：目录含 **50** 个小文件，**20** 次 PROPFIND 与 REST 列表，**32 MiB** 大文件上传与下载（逐字节校验和一致）。容器峰值内存用 `docker stats` 约 150 ms 采样；客户端 RSS 同步采样。原始报告：[`standalone-compose.json`](benchmarks/standalone-compose.json)、[`workerd-compose.json`](benchmarks/workerd-compose.json)、[`cloudflare-local.json`](benchmarks/cloudflare-local.json)、[`public-simulated.json`](benchmarks/public-simulated.json)。

| 环境 / 条件                                     | Profile  | PROPFIND 均值 / p50 / p95 (ms) | REST 均值 / p50 / p95 (ms) | 上传 MiB/s | 下载 MiB/s | 客户端 RSS 峰值 | 服务端容器峰值（相对基线） |
| ----------------------------------------------- | -------- | ------------------------------ | -------------------------- | ---------- | ---------- | --------------- | -------------------------- |
| Standalone Docker Compose（本机回环/内网）      | loopback | 13.78 / 7.17 / 26.03           | 8.40 / 5.25 / 18.73        | 75.54      | 215.01     | 138.7 MiB       | 63.7 MiB（+10.3 MiB）      |
| workerd Docker Compose（本机回环/内网）         | loopback | 6.27 / 5.95 / 8.29             | 6.87 / 5.79 / 9.63         | 63.43      | 302.46     | 127.3 MiB       | 198.0 MiB（+128.7 MiB）    |
| 本地 Cloudflare Workers 运行时（本机回环/内网） | loopback | 10.98 / 10.36 / 13.05          | 10.82 / 10.35 / 12.66      | 45.48      | 426.80     | 145.6 MiB       | 无容器采样（进程内运行时） |
| Standalone 经本机 TCP 代理模拟公网              | public   | 83.41 / 78.77 / 102.66         | 74.82 / 67.53 / 98.67      | 1.18       | 1.38       | 95.0 MiB        | 本次未采样                 |

- 回环/内网结果说明应用与两种自托管运行时的基线：Standalone 吞吐高、内存增量小；workerd 目录延迟更低但需要更多容器内存（包含 Node 网关与 workerd isolate）；本地 Workers 运行时下载最快、上传受开发服务器流式路径影响。
- **公网模拟**通过 `scripts/wan-proxy.ts` 在本机 TCP 代理上为每个转发块注入 50 ms 往返延迟与 20 Mbit/s 单向带宽上限（每块延迟+限速，非真实运营商链路）；目录延迟上升到约 75–83 ms，吞吐受延迟/带宽限制降到约 1.2–1.4 MiB/s。本报告不把它们当作真实公网结果。
- 真实公网复测需部署后对公网 HTTPS 地址运行同一命令并记录：

```sh
DAVORA_BENCH_PASSWORD='...' node scripts/benchmark.ts \
  --url https://files.example.org --user admin \
  --profile public --label public-production --large-mb 32 --files 50 --iterations 20 \
  --output docs/benchmarks/public-production.json
```

## 5. 已知限制

1. **导入目标必须为空 scaffold**：已初始化且只有单个管理员和根目录的目标才允许导入；已有文件、额外目录、凭据、授权、分享、上传或提交记录会返回 `409 target_not_empty`。回退到已有数据的目标需使用新实例或原始卷备份。
2. **会话与临时状态不迁移**：网页会话全部失效，需重新登录；登录限流窗口、提交回执 `dav_commits`、未引用/已退休暂存对象不迁移。密码哈希和设备凭据摘要保留，原凭据继续可用，建议迁移后撤销不需要的设备。
3. **Cloudflare 目标请求体限制**：把归档导入到新的 Cloudflare Workers 目标时，每个对象与元数据都是 HTTPS 请求体，受 Workers 套餐请求体上限（常见 100 MB）限制；大文件可能被平台拒绝。Cloudflare → 自托管方向（推荐）以及 Standalone/workerd 本地目标不受该 100 MB 限制（Standalone 流式写盘；workerd 走本地网关与固定长度流）。元数据请求当前限制为 512 MB 上限内的实际元数据字节数，清单创建请求 32 MB；超大变更/审计历史需评估元数据体积。
4. **finalize 会重新读取并校验全部对象**：保证存储损坏能被发现再切换，但耗时与数据量线性相关；在 Workers 上大对象导入还受 CPU/请求时长限制，建议把大归档导入自托管目标。
5. **冻结是全局单实例锁**：冻结期间所有应用写入返回 423，定时清理跳过；只允许一个导出或导入会话；进程崩溃后冻结与会话持久化，需要 `unfreeze`/`cancel` 或续传；长耗时导出会延长不可写窗口。
6. **`system/maintenance` 的 `asOf`**：仅管理员可调用；传入未来时间会提前清理过期会话/限流记录并推进对象回收，可能删除超过观察期的未引用对象，生产环境应使用默认当前时间或确认影响后再用。
7. **运行时可移植性边界**：归档包含可迁移逻辑数据与对象，不包含运行时配置、TLS 证书、代理密钥、Cloudflare 绑定或 workerd 实验性数据目录布局；workerd 需通过 HTTPS 导出/导入，不要直接复制其数据目录。
8. **真实云端、Access、Finder 公网证书与真实公网性能未在本机完成**：已在本地 Workers 运行时、三模式 HTTPS 矩阵和模拟公网链路验证；正式发布前应在实际部署环境执行一次真实 Cloudflare/自托管入口的导出、导入、Finder 挂载信任证书和公网基准并保存记录。Access 保护时可使用 `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET` 或 `--header`。
9. **归档未压缩**：归档约为数据体积，包含敏感哈希；应加密存储并限制文件权限；迁移工具当前位于仓库脚本，需要在匹配版本的源码检出中运行 Node.js 24。
