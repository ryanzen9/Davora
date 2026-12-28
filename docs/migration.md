# 迁移、备份与恢复

[English](migration.en.md) · [部署指南](deployment.md) · [Compose 自托管](compose.md) · [验证记录](validation.md)

同一套带版本的导出/导入工具用于：把 Cloudflare Workers 实例迁到自托管、在 Standalone 与 workerd（Beta）之间互迁、升级前做可移植备份，以及校验失败或切换失败后的恢复/回退。原始 D1/SQLite 和 R2/数据卷备份仍适用于同一运行时的整卷恢复，详见 [Compose 指南](compose.md) 和 [workerd 指南](workerd.md)。

## 支持方向与前提

| 源模式 → 目标模式           | 方式                         | 状态                                                                                         |
| --------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------- |
| Standalone → Standalone     | 归档导出/导入                | 已验证（含 HTTPS、重启恢复与校验失败用例）                                                   |
| Standalone ↔ workerd        | 归档导出/导入                | 已验证（两套 Docker Compose 实测）                                                           |
| Cloudflare Workers → 自托管 | Worker HTTPS 导出 + 本机导入 | 已在本地 Workers 运行时（D1/R2 绑定）通过同一 CLI 交叉验证；真实云端需按下方命令在部署后执行 |
| 备份 → 全新实例             | 归档导入                     | 已验证（回退/恢复演练）                                                                      |
| 任意模式 → 非空目标         | —                            | 拒绝（`409 target_not_empty`），避免覆盖现有数据                                             |

工具位于仓库 `scripts/migrate.ts`，只需要 Node.js 24 和 HTTPS 访问权限，不依赖 Bun、wrangler 或宿主上的数据库文件。请使用与目标实例版本一致的仓库检出运行：

```sh
export DAVORA_MIGRATE_PASSWORD='管理员密码'
node scripts/migrate.ts --help
```

密码也可通过 `--password` 传入，但会进入 shell 历史；推荐使用环境变量，用完即取消。`--insecure` 仅用于本机自签证书的验收环境，不要用于公网连接。

## 迁移内容

归档是未压缩的 POSIX tar（约等于源数据大小，包含敏感哈希，建议保存时使用 `umask 077` 并加密保管），结构为 `manifest.json`、`metadata.json` 和 `objects/<storage-key>`。清单带格式版本、对象大小、每个对象与元数据的 SHA-256、统计摘要和归档 ID；元数据带独立版本与 schema 版本。

| 迁移                       | 说明                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 用户、角色、停用状态、配额 | 保留 ID、用户名、密码哈希、`auth_version`、配额；原网页密码继续可用                                                                  |
| 设备凭据                   | 保留 ID、摘要、作用域路径/资源 ID、授权绑定、权限和撤销状态；原设备密码继续可用，只读/降权/撤销策略保持一致                          |
| 目录资源与授权             | 保留稳定资源 ID、父目录、路径、版本/ETag、自定义属性、对象引用、授权记录                                                             |
| 对象内容                   | 保留对象 key、大小、内容类型和字节；逐对象核验 SHA-256                                                                               |
| 公开分享                   | 保留公开 ID 和内容映射                                                                                                               |
| WebDAV 锁                  | 迁移锁记录（含令牌、深度、到期时间与 owner XML）；过期锁不会生效，迁移期间冻结写入避免并发锁变更                                     |
| 变更历史与审计             | 保留 `dav_changes`（含游标与顺序号）、`audit_events`、上传记录与初始化信息，使原有同步游标和审计序列继续有效                         |
| 不迁移                     | 网页会话（全部失效，迁移后需重新登录）、登录限流窗口、提交回执 `dav_commits`、未引用/已退休的暂存上传、定时任务状态与运行时 TLS/配置 |

迁移后请在限制入口验证时不开放公开访问。确认后更新客户端中的 HTTPS 地址（Finder/WebDAV 挂载、反向代理域名与证书）；服务端不保存固定主机名。凭据和分享 ID 不变，但公开链接的域名由新入口决定。

## 冻结与导出

导出会先通过管理员会话创建导出冻结（`POST /api/v1/admin/migration/freeze`）。冻结期间所有应用写入（REST、DAV 写方法、管理接口）返回 `423 migration_frozen`，维护任务跳过对象与认证清理；只读请求和迁移管理接口保持可用。除 HTTP 中间件外，SQLite/D1 触发器也在应用表上强制执行冻结，因此检查通过后仍在流式上传或等待提交的写请求无法在快照后落地；导入创建会话时，目标空 scaffold 预检、冻结获取和会话创建在同一写事务内完成。元数据在单个数据库事务中读取，随后按元数据引用的对象逐个下载并计算校验和。

```sh
umask 077
node scripts/migrate.ts export \
  --url https://source.example.org \
  --user admin \
  --output backup/source.davora.tar \
  --source-label standalone

node scripts/migrate.ts verify --input backup/source.davora.tar
```

- 导出成功或失败后 CLI 都会尝试解除冻结；进程被强制终止时冻结仍保留在数据库中，可用 `node scripts/migrate.ts status ...` 查看，用 `node scripts/migrate.ts unfreeze ...` 解除。
- `verify` 在本地检查 tar 完整性、清单版本、元数据预检、对象大小和全部 SHA-256；校验失败会以非零状态退出。导出过程中的大小或元数据校验失败不会留下半成品归档（使用临时文件原子重命名）。
- 源端数据不会被导出修改或删除；导出成功解除冻结后源端可继续服务。建议在低写入窗口执行导出，缩短冻结时间。

## 目标预检、导入与切换

1. 在受限网络中启动/部署一个**全新**实例（Standalone、workerd 或新的 Workers 实例），完成管理员初始化。目标只能是刚初始化的空 scaffold（一个管理员和根目录），不能已有文件、额外目录、凭据、授权或分享。
2. 运行导入。CLI 先本地 `verify` 归档，再登录目标；如果目标没有活动导入会话，会先导出目标备份（`--backup` 指定路径，默认生成带时间戳的 `.target-backup-*.davora.tar`），然后创建导入会话并冻结目标写入。

```sh
node scripts/migrate.ts import \
  --url https://127.0.0.1:8787 \
  --user admin \
  --input backup/source.davora.tar \
  --backup backup/target-before-import.davora.tar \
  --insecure
```

导入会话按以下顺序执行，任一步失败都不会替换目标元数据：

1. 服务端校验清单格式/版本与目标空 scaffold，创建导入会话并冻结写入；
2. 上传元数据 JSON（字节数、SHA-256、表结构与引用关系预检：用户/管理员、路径树、父目录、对象引用、授权、凭据视图策略、锁、分享、变更历史和审计）；
3. 逐对象上传（每次校验 Content-Length、大小和 SHA-256，不符返回 `400/422` 且不记录完成）；HTTP 网络错误或 `5xx` 自动重试 4 次；
4. finalize 重新读取存储中的每个对象核对大小和 SHA-256，再在单个数据库事务中替换全部可迁移元数据；
5. 同一事务末尾的校验触发器核对用户数、资源数、文件数、总字节数、变更历史数、初始化记录、每个用户的根目录/用量一致性和对象引用非空；不一致会 `RAISE(ABORT)` 使整个事务回滚；
6. 校验通过后原子地清除冻结与导入会话、恢复写入，CLI 再核对返回的统计摘要与清单一致后输出成功摘要。

### 中断、重试与校验失败

| 情况                             | 行为                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 上传中断、目标重启或存储暂时失败 | 导入会话、冻结状态和已完成对象记录持久化；目标元数据未变且写入仍返回 423。重新执行**同一条导入命令**会识别相同归档摘要，跳过已完成对象并续传剩余对象，不会覆盖目标 |
| 元数据或对象上传校验失败         | 返回 `422 metadata_invalid` / `checksum_mismatch`；对象不记录完成；目标元数据保持不变                                                                              |
| finalize 发现存储对象被破坏      | 返回 `422 object_verification_failed`，不提交元数据；失败对象从已完成记录中移除，重新执行同一命令会重新上传该对象后再提交                                          |
| 目标已有活动导入会话且是不同归档 | 返回 `409 import_in_progress`；先用 `cancel --session <id>` 取消旧会话，或使用匹配的归档续传                                                                       |
| 需要放弃导入                     | `node scripts/migrate.ts cancel --url ... --user admin --session <id>` 删除已上传对象、清除会话和冻结；目标仍是原来的空 scaffold                                   |
| 目标已有用户数据                 | 创建会话前返回 `409 target_not_empty`，不做任何修改                                                                                                                |

```sh
# 查看冻结/导入会话状态
node scripts/migrate.ts status --url https://target.example.org --user admin

# 取消中断的导入并恢复目标写入
node scripts/migrate.ts cancel --url https://target.example.org --user admin --session <session-id>
```

### 切换与回退

- 源实例在导出后保持完整可用，**直到你确认切换**。切换前把目标限制在回环/内网或访问策略后，验证管理员与普通用户登录、旧设备凭据、授权目录、文件下载/Checksum、公开分享和同步游标；验证通过后再切 DNS/反向代理流量。
- 若切换前验证不通过：继续使用源实例；目标实例可丢弃，或取消导入后重新导入。若已经导入并需要回退，使用导入前 `--backup` 生成的归档，在另一个全新实例上导入并验证后切回。
- 导入完成会清空目标原有网页会话，原目标管理员密码不再有效；应使用源实例的用户密码登录（密码哈希已迁移）。如原目标管理员是临时账号，迁移后不存在该账号。
- 迁移后建议撤销不再需要的旧设备凭据并重新签发，保留的公开分享如不再需要请取消发布。

## Cloudflare Workers 转自托管

1. 先按[部署指南](deployment.md)确认 Worker 的访问限制，避免迁移冻结期间暴露入口。若 Cloudflare Access 保护整个主机，为迁移工具配置仅限管理员/CI 的 Service Auth 策略，并通过环境变量 `CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` 发送服务凭据；其他受保护入口可重复 `--header 'Name: Value'`（避免把密钥写入命令历史）。
2. 对已部署 Worker 运行与上面相同的 `export` 命令（管理员需为网页管理员账号；`--url` 填实际 Worker HTTPS 源）：

```sh
node scripts/migrate.ts export \
  --url https://files.example.org \
  --user admin \
  --output backup/cloud-davora.tar \
  --source-label cloudflare
```

3. 导出包含 D1 元数据和 R2 对象内容，不会删除或停止云端资源。随后在自托管目标（推荐 Standalone）按上文导入并验证；确认运行稳定后再清理旧 Worker/D1/R2 与访问策略。云端仍作为源实例保留期间，源端解除冻结后继续可写；若两者之间还有新增文件，需要重新导出迁移或在切换前停止云端写入。
4. 已知限制：Cloudflare Workers 请求体受套餐上限限制（常见为 100 MB），把归档导入到新的 Cloudflare Workers 目标时单个大对象上传可能被平台拒绝；从云端迁到自托管目标不受此限制（导入目标是本机 Standalone/workerd）。详见[验证记录与已知限制](validation.md)。

## 运维与维护入口

- 每日 03:00 UTC 定时清理和导入/导出共用的回收逻辑在冻结期间自动跳过（返回 `collected: 0`）。
- 需要立即清理或演练恢复时，管理员可调用 `POST /api/v1/admin/system/maintenance`（可带 `{"asOf":"ISO 时间"}` 控制清理截止时间，仅管理员可用；会记录 `system.maintenance_run` 审计事件）。冻结期间该写接口返回 `423`。`asOf` 设为未来时间会按该时间清理过期会话/限流记录并推进对象回收阶段，生产环境慎用；日常保持默认当前时间即可。
- 迁移工具和完整验收证据见[验证记录](validation.md)，包括三模式回归矩阵、故障注入覆盖、跨模式迁移/回退演练和性能基准。
