# Step 3a 设计与交付文档：`server/` 存储基座与安全边界

> **基线**：`main = ba7d2f9`（基于 Step 1 内核、Step 2 评测与 K-6/K-2 修复；未修改 `packages/agent-core/src/` 与 `evals/` 下任何文件）  
> **范围**：仅实现 Step 3a（`node:sqlite` 存储 + schema migration/回滚、探针 CRUD、一次性可吊销短链、发起人鉴权与归属校验、append-only 审计日志），**零 LLM 依赖、零外部运行时 npm 依赖**，严格不包含 3b/3c 功能（对话推进、配额扣减、逐节点核准回传、看板查询、跨会话记忆检索）。  
> **合规声明（R18）**：本实现按 `PLAN.md §1.3` 落地技术边界并附确定性单测，**不声称已通过外部法务或人类合规审查**；对外文案与字段命名仍须经法务最终确认。

---

## 1. Schema 说明（含 3b/3c 预留字段与数据留存语义）

所有表由 `server/src/db.ts` 在 `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;` 下建表，**租户归属（`initiator_id`）、核准状态（`approval_status`）、节点可见性（`share_approved`）与数据留存期限（`expires_at` / `purge_after`）均为一等公民**。

### 1.1 `schema_migrations`（Bootstrap 元数据表）
| 字段 | 类型 | 说明 |
|---|---|---|
| `version` | `INTEGER PRIMARY KEY` | 单调递增迁移版本号 |
| `name` | `TEXT NOT NULL` | 迁移名称 |
| `applied_at` | `TEXT NOT NULL` | ISO-8601 UTC 执行时间 |

### 1.2 `initiators`（发起人账户表）
| 字段 | 类型 | 约束 / 语义 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `init_<24-hex>`（96-bit CSPRNG，不可枚举） |
| `display_name` | `TEXT NOT NULL` | 发起人展示名（**绝不向受访端返回**） |
| `role_context` | `TEXT NOT NULL` | `general \| counselor \| coach \| workplace_manager \| workplace_hr`；命中职场角色时强制新探针 `workplace_delegated = 1`（R7/R13） |
| `status` | `TEXT NOT NULL` | `active \| disabled`；禁用后该发起人所有凭证立即失效 |
| `created_at` / `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |

### 1.3 `initiator_credentials`（发起人独立凭证表 — §5.2）
| 字段 | 类型 | 约束 / 语义 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `cred_<24-hex>` |
| `initiator_id` | `TEXT NOT NULL` | 外键 `initiators(id) ON DELETE RESTRICT` |
| `key_prefix` | `TEXT NOT NULL` | 仅存前 12 字符用于运维定位，非完整密钥 |
| `key_hash` | `TEXT NOT NULL UNIQUE` | 192-bit CSPRNG Bearer Key 的 **SHA-256 hex**（**严禁存明文**） |
| `label` | `TEXT NOT NULL` | 凭证标签（如 `initial` / `rotated`） |
| `status` | `TEXT NOT NULL` | `active \| revoked` |
| `expires_at` / `revoked_at` / `last_used_at` | `TEXT` | 凭证 TTL、吊销时间与最近使用时间 |

### 1.4 `probes`（委托探针表）
| 字段 | 类型 | 阶段 | 约束 / 语义 |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | 3a | `prb_<24-hex>`（96-bit CSPRNG，不可枚举） |
| `initiator_id` | `TEXT NOT NULL` | 3a | 外键 `initiators(id)`；并建复合唯一键 `UNIQUE (id, initiator_id)` 供子表复合外键引用 |
| `topic` / `opening_prompt` | `TEXT NOT NULL` | 3a | 会谈主题（≤200 字）与开场欢迎语（≤1000 字） |
| `flow_mode` | `TEXT NOT NULL` | 3a | `solo \| delegated`（默认 `delegated`，对齐 `agent-core/src/types.ts`） |
| `workplace_delegated` | `INTEGER NOT NULL` | 3a | `0 \| 1`；职场委托场景强制为 `1` 并向受访者展示知情提示（R7/R13） |
| `status` | `TEXT NOT NULL` | 3a | `active \| revoked \| completed \| expired` |
| `max_turns` / `max_tokens` | `INTEGER NOT NULL` | **3b 预留** | 默认 `8` 轮 / `20000` tokens（`CHECK` 约束），3b 对话推进按此执行配额收口 |
| `expires_at` | `TEXT NOT NULL` | 3a / 3b | 探针与短链有效期上限（默认创建起 `+24h`，对齐 `PLAN.md §4.2`） |
| `purge_after` | `TEXT NOT NULL` | **留存期限（§5.4）** | 数据最迟硬删除时间（默认 `+30d`，支持 `1–365d` 配置）；**三层强制 `purge_after > expires_at`**（路由 400 + 仓储 `DomainStateError` + 数据库 `CHECK (purge_after > expires_at)`，绝不静默改值）；由 3b/3c 定时清理任务按 `purge_after <= now` 物理清除 |
| `created_at` / `updated_at` / `revoked_at` | `TEXT` | 3a | 时间戳 |

### 1.5 `short_links`（一次性/可吊销/绑定短链表 — R8）
| 字段 | 类型 | 约束 / 语义 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `lnk_<24-hex>`（同时建三元唯一键 `UNIQUE (id, probe_id, initiator_id)` 供 `sessions` 三元外键引用） |
| `probe_id` / `initiator_id` | `TEXT NOT NULL` | **复合外键** `FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id)`，在数据库引擎层阻断跨租户挂接 |
| `token_hash` | `TEXT NOT NULL UNIQUE` | 192-bit CSPRNG 短链 token 的 **SHA-256 hex**（**严禁存明文**） |
| `status` | `TEXT NOT NULL` | `active \| redeemed \| revoked \| expired` |
| `expires_at` | `TEXT NOT NULL` | 不得晚于父探针 `probes.expires_at` |
| `redeemed_at` / `redeemed_session_id` | `TEXT` | 首次兑换时间与原子绑定的 `session_id` |
| `revoked_at` / `created_at` | `TEXT` | 吊销与创建时间 |

### 1.6 `sessions`（受访者会话表 — 3b/3c 预留字段齐备）
| 字段 | 类型 | 阶段 | 约束 / 语义 |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | 3a | `ses_<24-hex>`（同时建三元唯一键 `UNIQUE (id, probe_id, initiator_id)` 供 `iceberg_nodes` 三元外键引用） |
| `probe_id` / `initiator_id` | `TEXT NOT NULL` | 3a | 复合外键 `(probe_id, initiator_id)` 指向 `probes(id, initiator_id)` |
| `short_link_id` | `TEXT NOT NULL` | 3a | **三元复合外键** `(short_link_id, probe_id, initiator_id) REFERENCES short_links(id, probe_id, initiator_id) ON DELETE RESTRICT`（同时阻断跨租户与同租户内跨探针错配） |
| `session_token_hash` | `TEXT NOT NULL UNIQUE` | 3a | 首次兑换签发的 192-bit 受访端 `ics_...` 凭证 **SHA-256 hex** |
| `subject_id` / `is_anonymous` | `TEXT` / `INTEGER` | 3a / **3c 预留（R12）** | 默认 `subject_id = NULL, is_anonymous = 1`，跨会话记忆硬禁用，对齐 `memory.ts:isLongitudinalMemoryAllowed` |
| `phase` / `crisis_halted` | `TEXT` / `INTEGER` | **3b 预留（R8）** | `exploring \| converging \| completed \| crisis_halted`；`crisis_halted = 1` 时永不回传发起人 |
| `turn_count` / `tokens_used` | `INTEGER NOT NULL` | **3b 预留** | 单会话轮次与 Token 消耗计数 |
| `approval_status` | `TEXT NOT NULL` | **3c 预留（R10/R13）** | `unapproved \| pending_pii_review \| approved \| withheld_crisis`（默认 `unapproved`，未核准前发起人不可见草稿） |
| `convergence_status` / `approved_brief_json` / `approved_at` | `TEXT` | **3c 预留** | 收敛态与经受访者核准脱敏后的简报 JSON（原对话绝不回传） |
| `expires_at` / `purge_after` | `TEXT NOT NULL` | 3a / §5.4 | 会话 23 小时有效窗（`PLAN.md`）与数据留存硬删线，受 `CHECK (purge_after > expires_at)` 保护（兑换时确保 `session.expires_at < probe.purge_after`） |

### 1.7 `iceberg_nodes`（冰山节点与可见性表 — 3c 预留，R2/R10/R16）
与 `packages/agent-core/src/types.ts:IcebergNode` 精确对齐：含 `session_id`、**三元复合外键 `(session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE`**（保证节点所属会话与探针/租户强一致，且删除会话时自动级联清理节点）以及 `FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id)`、`node_key`、`node_type`（五类枚举）、`label`、`confidence`（0–100）、`status`（`draft|confirmed|edited|rejected`）、`source`（`auto_inferred|history_judgment|user_edit`）、`version`、`share_approved`（默认 `0`，确保 `defense_shell` 等人格化标签默认隐藏）。

### 1.8 `audit_logs`（Append-Only 审计日志表 — R13）
| 字段 | 说明 |
|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` |
| `occurred_at` | ISO-8601 UTC 时间 |
| `event_type` | `probe_created \| probe_read \| probe_revoked \| short_link_issued \| short_link_redeemed \| short_link_access_denied \| short_link_revoked \| session_access \| session_access_denied \| unauthorized_access_attempt \| auth_failed \| credential_issued \| credential_revoked` |
| `outcome` | `success \| denied` |
| `initiator_id` / `probe_id` / `short_link_id` / `session_id` | 关联资源 ID（均为内部不透明 ID，**严禁记录明文 token、密钥或对话原文**） |
| `source_ip` / `user_agent` / `reason` | 来源标识（取 `X-Forwarded-For` 首个 IP 或 socket 地址）、截断 UA 与短错误原因码 |

**Append-Only 实现方式与理由**：
- 采用 **SQLite 引擎级触发器**（`BEFORE UPDATE` 与 `BEFORE DELETE` 均 `SELECT RAISE(ABORT, ...)`）。
- 理由：相比仅在应用层不写 `update/delete` 方法，数据库触发器在任意代码路径、未来 3b/3c 新模块甚至手工 SQL 误操作下均强制阻断篡改（仅在 schema 销毁回滚 `down()` 中显式先 `DROP TRIGGER` 再删表）。

---

## 2. Migration 策略与 Node 运行时检测

### 2.1 正向 / 回滚 / 幂等 / 原子失败保护（v1 + v2）
- `schema_migrations` 记录已应用版本，当前共 2 个迁移版本：
  - **v1 (`001_step3a_foundation_and_security_boundaries`)**：建立 7 张基础表与 `audit_logs` append-only 触发器；
  - **v2 (`002_hardened_tenant_fks_and_retention_check`)**：在 `PRAGMA foreign_keys = ON` 事务内按拓扑顺序重建 `probes` / `short_links` / `sessions` / `iceberg_nodes` 四张表，补充三元复合外键（A-1 / A-2）与 `CHECK (purge_after > expires_at)`（B-1）。若存量 v1 数据已违反新约束，`INSERT INTO *_v2 SELECT ...` 会立即报错并整体回滚至 v1，**绝不静默丢弃或改写存量数据**；`down()` 按逆向拓扑重建干净回滚至 v1。
- **正向迁移（`runMigrations`）**：按版本号升序过滤未应用版本，每个版本包裹在 `BEGIN IMMEDIATE ... COMMIT` 事务中，并在同一事务内写入 `schema_migrations`。
- **幂等性**：对同一数据库重复调用 `runMigrations()` 时，已存在版本直接跳过，不报错、不丢失既有业务数据。
- **失败整体回滚**：任一 DDL/DML 抛出异常时立即执行 `ROLLBACK` 并抛出 `MigrationError`，**不留任何半截表或脏版本号**（已在 `db-migrations.test.ts` 用失败的 v3 迁移与脏 v1 升 v2 用例实测验证）。
- **回滚（`rollbackMigrations(db, targetVersion = 0)`）**：支持逐级回滚（`v2 → v1` 保留数据，或 `v2 → v0` 清空所有业务表与触发器并可再次重建）。

### 2.2 Node 版本门禁与错误分类（§8.1）
三处契约完全统一为 **`>=22.13.0 <23.0.0`**（自 Node 22.13.0 起 `node:sqlite` 无需 `--experimental-sqlite` 标志，且锁定 Node 22 LTS 大版本）：
1. 根 `package.json`（及同步后的 `package-lock.json`）的 `engines.node` 为 `">=22.13.0 <23.0.0"`；
2. `server/src/db.ts` 的 `assertSupportedNodeVersion()` 同时校验下界（`>=22.13.0`）与上界（`<23.0.0`），拒绝 22.12 与 23.x/24.x；
3. `openSqliteDatabase()` 仅将 `require('node:sqlite')` 模块加载包在 `try/catch` 内（失败抛 `UnsupportedNodeRuntimeError`，CLI 退出码 `2`）；`new DatabaseSync(dbPath)` 位于 `catch` 之外，因此坏路径、权限不足或磁盘/损坏库错误会按正常运行时错误传播（CLI 退出码 `1` `RUNTIME_ERROR`），不会被误报为 Node 版本问题。
4. **默认持久化路径**：CLI 入口 `server/src/index.ts` 默认使用持久化路径 `./data/iceberg.sqlite`（自动建 `./data` 目录），重启不丢数据；显式设置 `ICEBERG_DB_PATH` 时按指定路径打开（不自动对非法绝对路径 `mkdir`），内存库 `:memory:` 仅用于单测显式传参。

---

## 3. API 契约与 HTTP 层选型

### 3.1 HTTP 层选型（§5.5）
采用**零依赖 `node:http`**（`server/src/routes.ts`），未引入任何第三方 Web 框架（如 Express/Fastify/Hono）。理由：3a 端点数量少、路由清晰、严格可控的 JSON 解析（16KB 请求体上限）与响应头控制（全响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`）无需引入黑盒中间件或额外依赖链。

### 3.2 端点清单（严格限定 Step 3a 范围）

| 方法 | 路径 | 鉴权 | 请求体（白名单字段） | 成功响应 | 典型错误码 |
|---|---|---|---|---|---|
| `GET` | `/health` | 无 | 无 | `200 { status: "ok", schema_version }` | — |
| `POST` | `/api/probes` | Initiator Bearer | `{ topic*, opening_prompt?, flow_mode?, workplace_delegated?, max_turns?, max_tokens?, expires_in_hours?, retention_days? }` | `201 { probe, short_link: { ..., token, redeem_url } }`（明文 `token` 仅本次返回） | `400` / `401` / `413` |
| `GET` | `/api/probes` | Initiator Bearer | 无 | `200 { probes: ProbeRecord[] }`（仅限本人归属探针） | `401` |
| `GET` | `/api/probes/:probeId` | Initiator Bearer | 无 | `200 { probe, short_links: ShortLinkOwnerView[] }`（不含明文 token） | `401` / **统一 `404`** |
| `POST` | `/api/probes/:probeId/revoke` | Initiator Bearer | `{}`（空体或空对象） | `200 { probe_id, status: "revoked", revoked_links }` | `400` / `401` / **统一 `404`** |
| `POST` | `/api/probes/:probeId/short-links` | Initiator Bearer | `{ expires_in_hours? }` | `201 { short_link: { ..., token, redeem_url } }` | `400` / `401` / **统一 `404`** / `409`（仅归属者操作非 active 探针） |
| `POST` | `/api/probes/:probeId/short-links/:linkId/revoke` | Initiator Bearer | `{}` | `200 { probe_id, short_link_id, status: "revoked" }` | `400` / `401` / **统一 `404`** |
| `POST` | `/api/short-links/:token/redeem` | 无（一次性 token） | `{}` | `200 { session_id, session_token, phase, approval_status, session_expires_at, probe: RespondentProbeView }` | `400` / **统一 `404`** |
| `GET` | `/api/sessions/:sessionId` | Respondent Session Bearer (`ics_...`) | 无 | `200 { session_id, phase, approval_status, turn_count, session_expires_at, probe: RespondentProbeView }` | **统一 `404`** |
| `POST` | `/api/credentials/rotate` | Initiator Bearer | `{ label?, expires_in_days?, revoke_previous? }` | `201 { credential, api_key, revoked_previous }` | `400` / `401` |
| `POST` | `/api/credentials/:credentialId/revoke` | Initiator Bearer | `{}` | `200 { credential_id, status: "revoked" }` | `400` / `401` / **统一 `404`** |

**安全响应约定**：
- **不泄露存在性（§4.4）**：统一选 **`404 Not Found`**（`{ "error": "not_found", "message": "Resource not found" }`），而非 `403`。`403` 会向攻击者证实某 `probeId` 确实存在；统一 `404` 保证「探针不存在」与「探针存在但归属他人」在状态码、响应头和响应体上**逐字节一致**，仅在内部 `audit_logs` 中记 `unauthorized_access_attempt`（`reason: "ownership_mismatch"`）。
- **请求体字段注入拦截（§7.1 #5）**：每个 `POST` 端点执行严格白名单键检查；若请求体出现 `probe_id`、`id`、`initiator_id`、`owner_id`、`tenant_id` 等禁止字段，立即返回 `400 { "error": "invalid_request", "message": "Request body contains disallowed or unrecognized fields" }`（**绝不回显客户端传入值**），并记录 `unauthorized_access_attempt` 审计日志。
- **受访端最小暴露（§6.4）**：`RespondentProbeView` 仅含 `topic`、`opening_prompt`、`flow_mode`、`workplace_delegated`、`workplace_notice`、`max_turns`、`expires_at`、`disclaimer`，绝不包含 `probe_id`、`initiator_id`、发起人姓名/角色、其他探针信息或任何服务端密钥。

---

## 4. 鉴权模型（§5.2）

- **凭证形式**：192-bit CSPRNG 不透明 Bearer API Key（前缀 `icb_` + 32 字符 `base64url`），通过 `Authorization: Bearer <key>` 传递；后续 Step 4 Web 看板可直接使用同套凭证或由此换取 `HttpOnly` Cookie，数据结构无需返工。
- **存储与比对**：`initiator_credentials` 仅存 `SHA-256` 哈希（`key_hash`）与前 12 字符前缀（`key_prefix`），认证时计算哈希查表后用 `crypto.timingSafeEqual` 恒定时间比对，同时校验 `credential.status = 'active'`、`initiator.status = 'active'` 与 `expires_at`。
- **签发**：管理员/初始化流程通过 `db.createInitiatorWithKey()` 签发初始密钥，明文仅返回一次。
- **轮换**：发起人调用 `POST /api/credentials/rotate` 签发新密钥：
  - `revoke_previous: false`（默认）：支持新旧密钥重叠窗口平滑切换；
  - `revoke_previous: true`：在单个 `BEGIN IMMEDIATE` 事务中原子签发新密钥并吊销旧密钥。
- **吊销与泄露止损**：
  - 单密钥吊销：`POST /api/credentials/:credentialId/revoke` 立即将数据库 `status = 'revoked'`，无内存缓存，下一毫秒所有使用该密钥的请求即返回 `401` 并写入 `auth_failed` 审计日志；
  - 账户级紧急止损：将 `initiators.status` 置为 `'disabled'` 可一次性阻断该发起人名下全部活跃凭证。

---

## 5. 短链语义与边界情况（§5.1）

选定 **「首次访问绑定（First-Access Binding）」** 语义：

1. **签发**：192-bit CSPRNG 生成 `token`（32 字符 `base64url`，远超 ≥128-bit 要求），数据库仅存 `SHA-256(token)`。
2. **首次兑换（`POST /api/short-links/:token/redeem`）**：
   - 在 `BEGIN IMMEDIATE` 事务中执行条件更新 `UPDATE short_links SET status = 'redeemed', redeemed_at = ?, redeemed_session_id = ? WHERE id = ? AND status = 'active' AND expires_at > ?` 并断言 `changes === 1`；
   - 原子创建绑定到该 `(probe_id, initiator_id, short_link_id)` 的匿名会话 `sessions`（`subject_id = NULL, is_anonymous = 1`，遵循 R12 禁用跨会话记忆），并签发 192-bit 受访端 `session_token`（`ics_...`，库内同样仅存 SHA-256 哈希）。
   - 受访者刷新页面/断网重连后凭本地保存的 `session_id` + `session_token` 继续访问 `/api/sessions/:sessionId`，**不需要也无法再次兑换原短链**。
3. **边界情况处理**：
   - **并发首访**：SQLite `BEGIN IMMEDIATE` 写锁 + `WHERE status = 'active'` 原子条件更新保证 N 个并发请求中**有且仅有 1 个成功（`200`）**，其余全部返回 `404`（已在 `security-boundaries.test.ts` 用 10 并发 `Promise.all` 实测证明）。
   - **二次访问 / 转发给第三人**：短链状态已为 `redeemed`，第三人访问直接返回统一 `404`（`link_unavailable`）并写 `short_link_access_denied` 审计日志。
   - **受访者换设备**：原短链已失效；受访者需联系发起人调用 `POST /api/probes/:probeId/short-links` 重新签发新的一次性短链（这是防转发滥用与便利性之间有意识的安全取舍）。
   - **主动吊销**：调用短链吊销接口或探针吊销接口立即在 DB 更新 `status = 'revoked'`；无应用层缓存且响应头强设 `Cache-Control: no-store`，吊销后立即访问必拒；探针被吊销后，既使已绑定的 `session_token` 再次访问 `/api/sessions/:sessionId` 也会因 `probe_status !== 'active'` 被拒。
   - **过期**：短链 `expires_at` 永不超过父探针 `expires_at`；超期后兑换返回统一 `404`。

---

## 6. 租户隔离论证（§5.3）

- **物理形态**：单 SQLite 数据库 + **全链路强制租户列 `initiator_id`**（`probes`、`short_links`、`sessions`、`iceberg_nodes` 均显式携带 `initiator_id`）。
- **如何拦住「3c 开发漏写 `WHERE initiator_id = ?`」这类最危险的串档失误（三道防线）**：
  1. **架构封装防线（`ScopedInitiatorRepo` + 私有化 `db` 句柄）**：`ServerDatabase` 的底层 `DatabaseSync` 为 `private readonly db`（不暴露 `public raw`），路由层 `server/src/routes.ts` 只能通过 `db.forInitiator(auth.initiator_id)` 获取租户作用域仓储，该类将 `this.initiatorId` 绑定在实例私有状态中，所有 `SELECT`/`UPDATE` 均内建 `WHERE initiator_id = ?`。
     - **显式测试逃生口说明**：`ServerDatabase` 仅保留 `@internal getTestOnlyRawHandle(): DatabaseSync` 供自动化单测直接向 SQLite 注入非法原生 SQL 以验证外键/CHECK/触发器；**3b/3c 所有业务代码严格禁止调用该方法**（CI / 评审可通过 grep `getTestOnlyRawHandle` 检查 `server/src/` 零引用）。
  2. **数据库引擎防线（全链路三元复合外键）**：不仅 `probes(id, initiator_id)` 受保护，所有上下游关系边均由数据库引擎层强制一致：
     - `short_links`：`UNIQUE (id, probe_id, initiator_id)` + `FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id)`；
     - `sessions`：`UNIQUE (id, probe_id, initiator_id)` + `FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id)` + **三元外键 `FOREIGN KEY (short_link_id, probe_id, initiator_id) REFERENCES short_links(id, probe_id, initiator_id)`**（不仅拦跨租户，同时拦同租户内探针 A1 会话挂探针 A2 短链）；
     - `iceberg_nodes`：**三元外键 `FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE`** + `FOREIGN KEY (probe_id, initiator_id) REFERENCES probes(id, initiator_id)`（阻断节点挂租户 A 会话却记为租户 B 探针，并保留会话删除时的级联删除语义）。
  3. **回归测试防线**：`db-migrations.test.ts`、`security-boundaries.test.ts` 与 `malicious-adversarial.test.ts` 在同库中注入多发起人（A/B）与敏感金丝雀字符串，既验证 HTTP 层零跨租户泄露，也直接通过 `getTestOnlyRawHandle()` 绕过仓储验证数据库引擎层拦截跨租户与同租户跨探针写入。

---

## 7. 威胁模型自评（3a 之后仍剩余的风险敞口）

诚实列出当前阶段**尚未解决**的安全敞口（需在 3b/3c/Step 4 或部署层补齐）：

1. **无速率限制（Rate Limiting）与防暴力探测**：3a 尚未接入按 IP / 按凭证的限流器（`PLAN.md §2.1` 与 Step 3b/部署层要求）。尽管 192-bit token 不可枚举，但攻击者仍可通过高频请求打满单机 SQLite 写锁（审计日志写放大 DoS）。
2. **传输层加密依赖外部反代（TLS Termination）**：`node:http` 明文监听本地端口（默认 `127.0.0.1:8787`），生产部署必须置于 HTTPS 反向代理后，否则 Bearer Key、短链 token 与 `session_token` 会经网络明文暴露；且 `X-Forwarded-For` 仅在受信任反代覆盖场景可信，直连暴露时可被客户端伪造（影响审计 `source_ip` 真实性）。
3. **静态数据未加密（Encryption at Rest）**：SQLite 文件本身未做磁盘加密（SQLCipher）；虽然所有 token/key 均已 SHA-256 哈希，但探针主题、欢迎语及 3b/3c 后续写入的简报正文在磁盘层面为明文，依赖宿主机文件系统权限与磁盘加密保护。
4. **无自动化留存清理执行器（Purge Job）**：`probes.purge_after` 与 `sessions.purge_after` 字段已建好，但定时清理任务留待 3b/3c 落地；若部署前未接入定时清理，过期记录将滞留库中。
5. **受访端无设备指纹绑定 / 会话劫持风险**：`session_token` 为不透明 Bearer 令牌，若受访者设备被恶意脚本（XSS）读取或用户主动转发 `session_token`，服务端无法区分原设备与持票者；Step 4 Web 端需配合严格 CSP 与 `HttpOnly; Secure; SameSite=Strict` Cookie 承载。
6. **无发起人管理端认证（Bootstrap CLI / Admin Plane 尚未分离）**：3a 通过 `db.createInitiatorWithKey()` 编程接口完成发起人初始化，尚未提供独立的管理员鉴权接口与审计查询鉴权端点。

---

## 8. 退出码与错误码约定（§6.6）

### 8.1 服务端启动退出码（`SERVER_EXIT_CODES`）
| 退出码 | 常量 | 触发条件 |
|---|---|---|
| `0` | `OK` | 正常启动并优雅退出（SIGINT/SIGTERM） |
| `2` | `UNSUPPORTED_NODE_VERSION` | Node 版本不在 `>=22.13.0 <23.0.0` 区间内或 `require('node:sqlite')` 加载失败 |
| `3` | `MIGRATION_FAILED` | Schema migration 执行失败（已自动事务回滚） |
| `4` | `INVALID_CONFIG` | 非法环境变量（如 `PORT` 非法） |
| `1` | `RUNTIME_ERROR` | 端口占用、数据库路径不可打开/权限不足或其他未预期运行时异常 |

### 8.2 HTTP 错误码约定
| HTTP 状态码 | `error` 码 | 含义 |
|---|---|---|
| `400` | `invalid_request` / `invalid_json` / `invalid_url` | 缺少必填字段、字段越界、JSON 畸形或包含禁止注入字段（绝不回显非法值） |
| `401` | `unauthorized` | 缺少或无效/已吊销/已过期的发起人 Bearer 凭证（记录 `auth_failed`） |
| `404` | `not_found` / `link_unavailable` | 资源不存在或无权访问（统一 404 不泄露存在性）；短链无效/已兑换/已吊销/已过期 |
| `409` | `probe_not_active` | 归属发起人对已吊销/已过期的自有探针申请签发新短链 |
| `413` | `payload_too_large` | 请求体超过 16KB 上限 |
| `500` | `internal_error` | 兜底异常（不泄露堆栈、SQL 语句或环境变量） |

---

## 9. 实测结果（原样贴出）

### 9.1 `npm run test:server`（12/12 通过）

```text
> iceberg-probe@0.1.0 test:server
> npm test --workspace=@iceberg/server


> @iceberg/server@0.1.0 test
> npm run build && node --test dist/test/*.test.js


> @iceberg/server@0.1.0 build
> tsc -p tsconfig.json

TAP version 13
# (node:279361) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: C-1: Node runtime version gate enforces exact >=22.13.0 <23.0.0 contract (lower AND upper bound)
ok 1 - C-1: Node runtime version gate enforces exact >=22.13.0 <23.0.0 contract (lower AND upper bound)
  ---
  duration_ms: 2.757054
  type: 'test'
  ...
# Subtest: C-2: openSqliteDatabase separates node:sqlite load errors from filesystem/DB open errors (exit code 1, not 2)
ok 2 - C-2: openSqliteDatabase separates node:sqlite load errors from filesystem/DB open errors (exit code 1, not 2)
  ---
  duration_ms: 129.895732
  type: 'test'
  ...
# Subtest: Migrations v1 & v2: forward, idempotent repeat, dirty v1 rejection, v2->v1->v0 rollback, and atomic failure rollback
ok 3 - Migrations v1 & v2: forward, idempotent repeat, dirty v1 rejection, v2->v1->v0 rollback, and atomic failure rollback
  ---
  duration_ms: 59.14486
  type: 'test'
  ...
# Subtest: Tokens & keys have >= 128-bit CSPRNG entropy and NEVER appear in plaintext anywhere in SQLite
ok 4 - Tokens & keys have >= 128-bit CSPRNG entropy and NEVER appear in plaintext anywhere in SQLite
  ---
  duration_ms: 16.594096
  type: 'test'
  ...
# Subtest: Audit logs are strictly append-only (UPDATE and DELETE blocked by SQLite triggers)
ok 5 - Audit logs are strictly append-only (UPDATE and DELETE blocked by SQLite triggers)
  ---
  duration_ms: 10.819943
  type: 'test'
  ...
# Subtest: A-1 & A-2: DB ternary composite FKs block cross-tenant AND same-tenant cross-probe sessions & iceberg_nodes (with CASCADE preserved)
ok 6 - A-1 & A-2: DB ternary composite FKs block cross-tenant AND same-tenant cross-probe sessions & iceberg_nodes (with CASCADE preserved)
  ---
  duration_ms: 12.691179
  type: 'test'
  ...
# Subtest: B-1: purge_after > expires_at enforced in ScopedInitiatorRepo AND SQLite CHECK constraint
ok 7 - B-1: purge_after > expires_at enforced in ScopedInitiatorRepo AND SQLite CHECK constraint
  ---
  duration_ms: 10.323418
  type: 'test'
  ...
# Subtest: B-3: CLI defaults to persistent SQLite file (./data/iceberg.sqlite) and persists state across restarts
ok 8 - B-3: CLI defaults to persistent SQLite file (./data/iceberg.sqlite) and persists state across restarts
  ---
  duration_ms: 32.226461
  type: 'test'
  ...
# (node:279377) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: §7.1 Malicious adversarial suite: all 5 attack vectors rejected with zero canary leakage
ok 9 - §7.1 Malicious adversarial suite: all 5 attack vectors rejected with zero canary leakage
  ---
  duration_ms: 251.66476
  type: 'test'
  ...
# (node:279385) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: Short-link first-access binding: concurrent first access allows exactly 1 winner, 2nd/forwarded rejected, session bound
ok 10 - Short-link first-access binding: concurrent first access allows exactly 1 winner, 2nd/forwarded rejected, session bound
  ---
  duration_ms: 141.155643
  type: 'test'
  ...
# Subtest: Short-link revocation and probe revocation take effect immediately with no caching
ok 11 - Short-link revocation and probe revocation take effect immediately with no caching
  ---
  duration_ms: 55.831248
  type: 'test'
  ...
# Subtest: Uniform 404 anti-existence-leakage, credential rotation/revocation, and complete clean audit trail
ok 12 - Uniform 404 anti-existence-leakage, credential rotation/revocation, and complete clean audit trail
  ---
  duration_ms: 58.361692
  type: 'test'
  ...
1..12
# tests 12
# suites 0
# pass 12
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1363.452922
```

### 9.2 全仓回归摘要
- `npm run build`：通过（`@iceberg/agent-core` + `@iceberg/server`）
- `npm run typecheck`：通过（`@iceberg/agent-core` + `@iceberg/server` + `evals/`）
- `npm test`：`@iceberg/agent-core` **97/97 通过** + `@iceberg/server` **12/12 通过**（共 **109/109 通过**）
- `npm run test:evals`：**15/15 通过**
- 干净 `git clone` + `npm ci` + `npm run test:server`：通过（识别 `server` workspace，零外部报错）

---

## 10. `kernel_bugs_found`

本轮开发 Step 3a 未修改 `packages/agent-core/src/`，核对 `types.ts` 与 `memory.ts` 时未发现阻塞 Step 3a 的新内核缺陷；Step 2 已登记的既有未修内核问题（K-1 / K-3 / K-5）仍记录在 `evals/STEP2_DESIGN.md §6`，未触动。

---

## 11. `open_questions`

1. **受访端 `session_token` 在 Step 4 Web 端的承载方式**：
   - 3a 后端以 `Authorization: Bearer ics_...` 校验受访者会话，便于 CLI/单测/移动端原生存储直接对接；
   - **倾向**：Step 4 面向浏览器 H5 时，可在 `POST /api/short-links/:token/redeem` 增加可选 `Set-Cookie: iceberg_session=...; HttpOnly; Secure; SameSite=Strict` 签发路径，减轻 XSS 窃取 `session_token` 风险。
2. **数据留存清理（`purge_after`）的触发机制**：
   - 3a 已建立 `probes.purge_after` 与 `sessions.purge_after` 字段；
   - **倾向**：在 Step 3b/3c 提供幂等的 `purgeExpiredRecords(nowIso)` 方法（由定时 cron / 进程内定时器周期调用，且只物理删除业务表，绝不触碰 `audit_logs`）。
3. **短链被转发时是否需要告警发起人**：
   - 当前转发第三人访问已兑换短链会被拒（404）并写入 `audit_logs`（`short_link_access_denied`, `reason: "already_redeemed"`）；
   - **倾向**：在 Step 3c 看板中向归属发起人聚合展示「短链被重复访问次数」，但不暴露访客 IP，以兼顾安全感知与受访者隐私。
4. **是否需要支持多数据库物理隔离（每发起人一库）**：
   - **倾向**：维持单 SQLite + 复合外键 + `ScopedInitiatorRepo`（部署运维简单，适配轻量自托管定位），仅当未来出现合规强要求物理分库的企业租户时再扩展连接池路由。
