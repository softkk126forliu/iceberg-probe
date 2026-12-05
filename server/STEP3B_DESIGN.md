# Step 3b Design Document — 对话推进、配额与受访端隔离

> **分支**：`feat/step3b-dialogue-quotas`（基线：`main @ 43f1fa1`；已含 PR #6 全部 7 项评审返工修复）
> **状态**：已实现并通过确定性离线单测、§5.1 恶意对抗测试及 PR #6 7 项专项复现测试（全仓 135/135 通过；真实 LLM 调用留作手动验证章节，未进单测）
> **合规边界提醒（R18）**：本文档中的所有受访端提示、收口文案与留存设计均为工程最小闭环实现，**未经法务或合规评审确认**，对外发布前须由法务/隐私团队审核。

---

## 1. 范围与边界（3b 做了什么 / 明确留给 3c 的内容）

### Step 3b 已交付范围
- **多轮对话状态持久化与跨请求重建**：通过 Migration `v3`（`003_step3b_dialogue_state_and_usage`）新增 `session_runtime_states`（含 3a 存量会话自动回填）、`llm_usage_logs`、`global_budget_reservations` 与 `session_turn_leases`，在 HTTP 请求之间完整重建 `@iceberg/agent-core` 的 `SessionState` 并与 `runTurn` / `runEscapeToBrief` 闭环对接。
- **三重配额与跨会话/跨实例全局总上限**：单会话轮次上限（`max_turns`）、基于内核 `usage` 累计 Token 上限（`max_tokens`）、探针/会话有效期窗口，以及基于 DB 原子预留表（`global_budget_reservations`）的运营级每日全局成本/Token 熔断器。
- **三层并发防超支与独立记账**：单进程快速失败互斥锁（`SessionTurnLock`）+ 多实例共享 DB 租约表（`session_turn_leases`）+ 数据库 `BEGIN IMMEDIATE` 乐观锁（`state_version`）与 `probes.status` 写事务内重查；真实 LLM 消耗通过 `recordLlmUsage()` 在独立事务中**先于状态提交**落库，绝不因版本冲突回滚丢账。
- **优雅收口与逃生开关**：配额触达时自动编译结构化简报（未触底稳定时显式标明 `未触底收敛`）并返回 HTTP `200` 而非生硬 `429`；提供 `POST /api/sessions/:sessionId/escape` 零 LLM 调用立即收口；所有状态提交结果均经辨别联合类型显式消费，冲突时绝不假返回 `200 completed`。
- **受访端隔离与防代理滥用**：服务端托管 `OPENROUTER_API_KEY`、受访端响应与错误零密钥/零发起人泄露、严格参数白名单拦截 LLM 代理注入、所有输入强制走六层 `runTurn` 不可信数据隔离边界。
- **R8 危机无条件清空与 R12 跨会话记忆关闭**：危机触发时通过独立的 `scrubSessionForCrisis()` 无条件清空节点/加密对话/交付物并回溯屏蔽该会话的全部发起人用量统计（不依赖 `state_version` 或 `probes.status`）；`memory_store` 固定为 `undefined` 且租户固定为匿名受访者。

### 明确留给 Step 3c 的内容（本步未实现）
- 受访者逐节点确认/编辑/勾选回传权限（`share_approved` 审批工作流）与审批后写入 `approved_brief_json`。
- PII 二次核验界面与脱敏交付页。
- 发起人看板查询已核准简报（目前 `GET /api/probes/:id` 仍仅返回探针与短链元数据，不暴露任何对话内容）。
- 跨会话检索与长期记忆存储。

---

## 2. 会话状态持久化模型与数据库 Migration `v3`（含 B 组回填与写事务守卫）

### 2.1 冻结契约遵守
- **严禁改动 3a 既有 Migration**：`001_step3a_foundation_and_security_boundaries` 与 `002_enforce_ternary_fks_and_retention_check` 原封不动；3b 仅追加 `version: 3`（`003_step3b_dialogue_state_and_usage`），支持幂等执行、失败原子回滚以及 `v3 -> v2 -> v1 -> v0` 回滚。

### 2.2 新增表与 3a 强隔离范式沿用
全部 4 张 3b 新增表均沿用 3a 的**三元复合外键** `FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE` 与时间窗口 `CHECK` 不变量：
1. **`session_runtime_states`**：存储内核状态字段、`encrypted_history_ciphertext`、`respondent_deliverables_json`、`state_version` 乐观锁版本，以及 `CHECK (history_purge_after > history_expires_at)`。
2. **`llm_usage_logs`**：逐轮真实用量审计表（`usage_day`, `turn_number`, `model_fast`, `model_deep`, `llm_call_count`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `latency_ms`, `estimated_cost_usd`, `degraded_to_template`, `is_crisis_session`）。
3. **`global_budget_reservations`**：全局每日预算原子预留表（`usage_day`, `reserved_tokens`, `reserved_cost_usd`, `status IN ('active','settled','released')`, `expires_at`, `created_at`），含 `CHECK (expires_at > created_at)`。
4. **`session_turn_leases`**：多实例共享单会话排他租约表（`session_id` 主键, `lease_owner`, `acquired_at`, `expires_at`），含 `CHECK (expires_at > acquired_at)`。

### 2.3 B 组 #1：`v3` 存量 3a 会话回填策略与兼容性
- **问题根因**：若 `v3` 仅建表不回填，从 3a（`v2`）升级而来的存量 `sessions` 在 `loadAuthenticatedSessionContext()` 中被 `LEFT JOIN` 兜底成 `state_version = 1`，随后调用真实 LLM 并在 `UPDATE session_runtime_states ... WHERE state_version = 1` 时命中 0 行回滚，导致存量会话每轮 409 且白烧钱。
- **回填实现**：`v3` `up()` 在创建 `session_runtime_states` 后立即执行幂等 `INSERT ... SELECT ... WHERE NOT EXISTS`：
  - `history_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', s.updated_at, '+24 hours')`
  - `history_purge_after = strftime('%Y-%m-%dT%H:%M:%fZ', s.updated_at, '+25 hours')`（严格满足 `CHECK (history_purge_after > history_expires_at)`，杜绝相等被拒）
  - `history_purged_at = CASE WHEN s.crisis_halted = 1 THEN s.updated_at ELSE NULL END`
  - **已终止会话兼容**：`phase IN ('completed', 'crisis_halted')` 的存量会话同样回填以保证表不变量完整，但在 `evaluatePreTurnQuota()` 与 `processEscape()` 入口均会按 `crisis_halted` / `phase === 'completed'` 直接拦截（返回 `409`），绝不会被误判为可继续对话的活跃会话。

### 2.4 B 组 #2：写事务内重查 `probes.status` 与 `probes.expires_at`
- **根因**：`runTurn()` 等待上游 LLM 期间若发起人即时吊销探针，仅靠轮前检查无法阻止 in-flight turn 落库，破坏 3a“即时吊销”契约。
- **守卫设计**：`commitSessionTurn()` 在 `BEGIN IMMEDIATE` 之后、任何 `UPDATE` 之前，显式重查：
  1. `SELECT status, expires_at FROM probes WHERE id = ? AND initiator_id = ?` —— 若非 `active` 则立刻 `ROLLBACK` 并返回 `{ committed: false, reason: 'probe_not_active' }`，路由层映射为 **3a 统一 `404`**（绝不返回 `403` 防存在性泄露）；若已过期且非显式过期整理收口（`allow_expired_closure !== true`）则返回 `probe_expired`。
  2. `SELECT crisis_halted FROM sessions WHERE id = ? ...` —— 若该会话已被并发危机流程熔断（`crisis_halted === 1`），绝不允许慢速普通轮次覆盖回写。
  3. 仅在以上守卫通过后再执行带 `WHERE ... AND state_version = ?` 的乐观锁更新。
- **例外边界**：危机清空（`scrubSessionForCrisis()`）**有意跳过** `probes.status === 'active'` 守卫 —— 即使探针在危机轮次进行中被吊销，R8 数据源清空仍必须无条件完成。

---

## 3. 原始对话内容的加密存储与部署密钥契约（§3.1，含 D 组 #6）

### 3.1 AES-256-GCM 静态加密与留存清理
- **加密方案**（`server/src/crypto.ts`）：使用 `AES-256-GCM`（12 字节 CSPRNG IV + 16 字节 Auth Tag），以 `session_id` 作为 AAD（防止跨会话密文替换攻击），将 `PrivateSessionBundle`（`history: DialogueTurnRecord[]` + 节点 `user_quote` / `history` 修订轨迹）加密后存入 `session_runtime_states.encrypted_history_ciphertext`，明文原话永不落库。
- **短期留存与清理**：默认留存 24 小时（`history_purge_after = history_expires_at + 1h`）；`ServerDatabase.purgeExpiredDialogueHistory(nowOverride?)` 清空过期密文与诊断记录并写入 `history_purged_at`，**绝不触碰只追加的 `audit_logs`**。

### 3.2 D 组 #6：加密密钥部署契约与生产环境变量清单
- **问题根因**：3a 已将默认数据库路径改为持久化 `./data/iceberg.sqlite`，若 `ICEBERG_HISTORY_ENCRYPTION_SECRET` 缺失时静默降级为进程随机密钥，服务重启后所有活跃会话的加密历史都将永久不可解密。
- **硬契约**（`resolveHistoryEncryptionKey()`，`server/src/crypto.ts`）：
  - 当 `dbPath !== ':memory:'`（持久化存储）时，**强制要求**配置 `ICEBERG_HISTORY_ENCRYPTION_SECRET` 且长度 **≥ 32 字符**；缺失或过短时在打开数据库/监听端口之前即刻抛出 `InvalidEncryptionConfigError`（CLI 以 `SERVER_EXIT_CODES.INVALID_CONFIG = 3` 退出，并输出 `openssl rand -base64 32` 可执行修复提示），**绝不静默降级为随机密钥**。
  - 仅在显式指定 `ICEBERG_DB_PATH=:memory:` 时允许省略密钥并使用进程内临时随机密钥；若显式传入了密钥，仍须满足 ≥ 32 字符最低长度。

#### 生产部署必需环境变量清单

| 环境变量 | 必填性 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `ICEBERG_HISTORY_ENCRYPTION_SECRET` | **持久化部署必填** | 长度 ≥ 32 字符（建议 `openssl rand -base64 32`） | 派生对话历史 AES-256-GCM 静态加密密钥；重启必须保持一致 |
| `OPENROUTER_API_KEY` | **启用对话推进必填** | `sk-or-...` | 仅服务端进程内使用，严禁返回给受访端或写入日志/DB；未配置时 `/turns` 显式返回 `503` |
| `ICEBERG_DB_PATH` | 可选 | 默认 `./data/iceberg.sqlite` | SQLite 文件路径；仅测试/临时环境可显式设为 `:memory:` |
| `ICEBERG_GLOBAL_DAILY_COST_CAP_USD` | 强烈建议配置 | 正浮点数，默认 `5.0` | 运营级每日全球成本硬上限（USD），触发全局熔断 |
| `ICEBERG_PUBLIC_BASE_URL` | 生产建议配置 | 默认 `http://127.0.0.1:8787` | 生成短链 `redeem_url` 的对外基址 |
| `HOST` / `PORT` | 可选 | 默认 `127.0.0.1` / `8787` | HTTP 监听地址与端口（`0..65535`） |

---

## 4. `SessionState` 跨请求重建方案与等价性验证（§3.2）

- **重建入口**：`reconstructSessionState(ctx, encryptionKey)`（`server/src/session.ts`）。
- **重建流程**：
  1. 以 Bearer `ics_...` 令牌通过 `loadAuthenticatedSessionContext()` 原子加载 `sessions` + `probes` + `session_runtime_states` + `iceberg_nodes`。
  2. 解密 `encrypted_history_ciphertext`（校验 `session_id` AAD）恢复 `history` 与节点的 `user_quote` / `history` 修订数组。
  3. 恢复所有内核状态字段并调用 `deriveIcebergDepth(graph)` 重新计算深度；硬编码 R12 匿名租户上下文（`subject_id: null, is_anonymous: true`）。
- **等价性验证**：`server/test/dialogue-and-quotas.test.ts` 对同一 `MockLLMProvider` 磁带对比"跨请求落库重建 2 轮"与"纯内存连续调用 `runTurn` 2 轮"，断言第 2 轮 Sensor prompt 真实携带第 1 轮原话且核心状态字段完全一致。

---

## 5. 三重配额模型、全局预算预留与独立记账（含 C 组 #3、#4）

### 5.1 配额矩阵

| 维度 | 配置位置 | 默认值 | 计量来源 | 触达后的动作 |
|---|---|---|---|---|
| **单会话轮次上限** | `probes.max_turns` | `8`（`1..20`） | `sessions.turn_count` | 自动优雅收口（HTTP `200` + 结构化简报） |
| **单会话 Token 上限** | `probes.max_tokens` | `20,000`（`1,000..100,000`） | 严格累加内核 `turnRes.trace.total_usage.total_tokens`（非估算） | 轮前或轮后触达即 0-LLM 优雅收口（HTTP `200` + 简报） |
| **有效期窗口** | `probes.expires_at` / `sessions.expires_at` | 探针 `168h` / 会话 `24h` | 服务器时钟比较 | 返回 HTTP `410 Gone`，若已有对话进度则附带已编译简报 |
| **全局每日总上限** | `ICEBERG_GLOBAL_DAILY_COST_CAP_USD` / `QuotaConfig` | `$5.00/天` & `2,000,000 tokens/天` | `llm_usage_logs` 实耗 + `global_budget_reservations` 在途预留 | 已有进度会话返回 `200` 优雅收口（0 LLM）；0 轮新会话返回 `503` |

### 5.2 C 组 #3：全局配额预留方案选择（选择方案 A：`global_budget_reservations`）
- **为何选择方案 A 而非方案 B（进程内全局锁）**：
  - 方案 B（进程内互斥锁）虽能挡住单进程内跨会话并发，但在多副本部署下会完全失效，且在 LLM 网络 I/O 期间若持锁会拖垮全站吞吐；
  - **方案 A** 在 SQLite `BEGIN IMMEDIATE` 写事务内完成"清理过期预留 → 汇总今日实耗与活跃在途预留 → 计算保守预留额度 → 校验 `actual + active_reserved + reserve <= cap` → 写入 `active` 预留行"，**仅持锁毫秒级 DB 事务，不跨越 LLM I/O**，同时适用于单进程跨会话与共享 SQLite 的多实例场景。
- **自适应预留额计算**：
  - 若显式配置 `estimated_turn_cost_usd` / `estimated_turn_tokens` 则严格按配置值预留；
  - 否则冷启动（当日 0 条记录）时按 `min(cap, DEFAULT_ESTIMATED_TURN_COST_USD=0.05 / 4000 tokens)` 预留（在极小预算下天然退化为最多 1 路并发探路，杜绝冷启动突发双倍超支）；当日已有真实记录后按观测最大单轮实耗预留，兼顾吞吐与严格不超支。
  - LLM 正常返回后由 `recordLlmUsage()` 原子将预留置为 `settled` 并记入真实消耗；若调用异常未记账，`finally` 自动调用 `releaseGlobalBudgetReservation()` 释放，并辅以 `expires_at` 防进程崩溃泄漏额度。

### 5.3 C 组 #4：Usage 独立记账与状态提交的解耦顺序
- **设计原则**：**乐观锁保护的是“状态不被并发写坏”，绝不能保护“花了的钱必须记账”**。
- **严格执行顺序**：
  1. `runTurn()` 返回后，**第一步**立即调用 `db.recordLlmUsage()` —— 在独立 `BEGIN IMMEDIATE` 事务中插入 `llm_usage_logs`、累加 `sessions.tokens_used`、并将预留置为 `settled`（**不带 `state_version` 条件、不带 `probes.status` 条件**）。
  2. **第二步**再执行状态提交（危机走无条件 `scrubSessionForCrisis()`，正常走带守卫的 `commitSessionTurn({ tokens_added: 0 })`）。
  3. 即使第二步因版本冲突或并发吊销而 `ROLLBACK` 并返回 `409` / `404`，第一步的真实花费已永久入账，全局熔断器永不失明、不可被并发冲突白嫖额度。
  4. （防御性兜底）若外部直接调用 `db.commitSessionTurn({ usage, ... })`，其内部同样会先独立执行 `recordLlmUsage()` 再进入带守卫的状态提交事务。

---

## 6. 三层并发安全架构与 20 并发/跨实例验证

1. **第一层（单进程快路径）**：`SessionTurnLock` 进程内排他互斥锁，毫秒级拦截同进程重叠请求，直接返回 `409 turn_in_progress`。
2. **第二层（多实例共享租约，#4）**：`session_turn_leases` 表在 `BEGIN IMMEDIATE` 中先清除超时租约再执行 `INSERT OR IGNORE`，确保多实例共享同一 SQLite 时仅 1 个实例可调用 LLM，败者在 LLM 调用前即以 `409` 快速失败，`finally` 释放租约。
3. **第三层（写事务乐观锁，#7）**：`session_runtime_states.state_version` 在提交时兜底防护（即使发生极端租约超时仍不写坏状态）。
4. **实测覆盖**：
   - 同进程 **20 并发**同会话请求（`malicious-adversarial-3b.test.ts`）：恰好 1 个 `200`、19 个 `409`，`turn_count === 1`。
   - **10 并发不同会话**连续 3 轮冲击全局日上限（`rework-3b-review-fixes.test.ts` #3）：日成本与日 Token **严格 ≤ 上限**，且结束时活跃预留归零。
   - **双实例共享文件**并发打同一会话（`rework-3b-review-fixes.test.ts` #4）：恰好 1 个实例调用 provider 返回 `200`，另 1 个实例零 LLM 调用直接返回 `409`。

---

## 7. 优雅收口、逃生开关与提交返回值强消费（§3.3，含 A 组 #7）

- **触底与未触底区分**：基于 `isCoreBStable(state)` 判定；未稳定触底时显式标记 `convergence_status: 'unconverged_budget_exhausted'`、`low_confidence_warning: true` 及 **「未触底收敛」** 文案。
- **尊重性文案区分**：`CLOSING_MESSAGES` 明确区分 `escape_requested`（主动逃生，0 次 LLM 调用）与 `turn_budget_exhausted` / `token_budget_exhausted` / `global_budget_exhausted`（被动触顶），配额触顶返回 `200` 而非 `429`。
- **A 组 #7：禁止静默丢弃收口提交结果**：
  - `commitSessionTurn()` 与 `commitClosureOnly()` 统一返回严格辨别联合类型 `CommitSessionTurnResult = { committed: true; new_tokens_used: number } | { committed: false; reason: 'version_conflict' | 'probe_not_active' | 'probe_expired' | 'crisis_halted' }`。
  - `graceful_expired`、`graceful_converge`、`global_cap_exceeded`、`processEscape` 全部 4 个收口调用点及正常轮次提交均经 `mapCommitFailureToTurnOutcome` / `mapCommitFailureToEscapeOutcome` 穷尽分支处理。
  - **为何选择 fail-fast `409` 而非自动 reload 重试**：若版本冲突发生于收口瞬间，说明另一并发请求刚刚推进了节点图或触发了危机熔断；盲目覆盖重试可能把尚未被受访者看到的新状态或已熔断状态误收口。返回明确的 `409 turn_in_progress`（若冲突原因是并发危机则返回 `409 crisis_halted`、并发吊销则返回统一 `404`）由客户端刷新状态后重试，语义最清晰且绝不产生假 `200 completed`。

---

## 8. 完整 API 契约与错误码矩阵

| 方法与路径 | 鉴权主体 | 成功响应 | 主要错误状态码 |
|---|---|---|---|
| `POST /api/sessions/:sessionId/turns` | 受访者 `Bearer ics_...` | `200 OK`（正常推进 / 优雅收口 / 危机熔断，含 `service_degraded` 显式标记） | `400`（参数非法或代理注入键）、`404`（未授权/不存在/探针已吊销，统一防枚举）、`409`（`turn_in_progress` / `session_completed` / `crisis_halted`）、`410`（`session_expired`，附已编译简报）、`503`（`service_budget_exhausted` / `llm_provider_unconfigured`） |
| `POST /api/sessions/:sessionId/escape` | 受访者 `Bearer ics_...` | `200 OK`（0 LLM 调用，返回 `escape_requested` 简报） | `404`（未授权/不存在/探针已吊销）、`409`（`turn_in_progress` / `session_completed` / `crisis_halted`） |
| `GET /api/usage` | 发起人 `Bearer icb_...` | `200 OK`（当前发起人的非危机用量汇总） | `401`（无效/撤销 Key 或受访者令牌越权） |
| `GET /api/sessions/:sessionId` | 受访者 `Bearer ics_...` | `200 OK`（含 `max_turns` 与 `convergence_status`） | `404`（统一防枚举） |

---

## 9. 受访端隔离与防 LLM 代理保护（§2.5）

1. **服务端托管密钥**：`OPENROUTER_API_KEY` 仅驻留服务端，即使上游异常堆栈内含密钥也不会进入任何受访端响应体/响应头/数据库/日志。
2. **严格身份边界**：受访者 `ics_...` 令牌访问全部 7 个发起人端点一律 `401` + `unauthorized_access_attempt` 审计；跨会话枚举统一 `404`；受访端白名单视图零发起人/他探针字段。
3. **防开放式代理**：`/turns` 仅允许 `{ text }`（≤ 2000 字符），拦截 `system`/`messages`/`model`/`prompt` 等注入键（`400` + 审计）；所有文本强制经 `<USER_UTTERANCE_DATA>` 隔离进入 `runTurn` 六层管线。

---

## 10. R8 危机不可回传的数据源级防线（§2.6，含 A 组 #5 设计判断）

### 为什么 `crisis scrub` 不需要（且禁止）使用乐观锁？
- **核心设计判断**：乐观锁（`WHERE state_version = ?`）保护的是“正常业务状态不被并发写坏”，其失败语义是“回滚并让客户端重试”。但 R8 危机不回传遵循**「宁可多删、不可漏删」**的安全铁律 —— 一旦受访者在任一请求中触发危机，受访者可能立即关闭页面离开，**绝不允许**因为另一个并发请求推进了 `state_version`（或发起人同时吊销了探针）就回滚清空操作、把节点/加密对话/简报留在库里，同时又向受访者展示“已暂停并保护隐私”的假熔断提示。
- **实现机制**（`ServerDatabase.scrubSessionForCrisis()`）：
  1. 在独立 `BEGIN IMMEDIATE` 事务中，**不带 `state_version` 条件、不带 `probes.status` 条件**无条件执行：
     - `DELETE FROM iceberg_nodes WHERE session_id = ? ...`
     - 清空 `session_runtime_states` 的 `encrypted_history_ciphertext` / `respondent_deliverables_json` / `last_diagnosis_json`，标记 `history_purged_at` 并推进 `state_version + 1`（阻止慢速并发普通轮次再回写）；
     - 置 `sessions.phase = 'crisis_halted'`、`crisis_halted = 1`、`approval_status = 'withheld_crisis'`、`convergence_status = NULL`、`approved_brief_json = NULL`；
     - 回溯将**该会话全部历史与当前轮次**的 `llm_usage_logs` 标为 `is_crisis_session = 1`（彻底消除发起人 `GET /api/usage` 统计侧信道，同时保留运营全局成本统计防绕过）。
  2. 叠加 `commitSessionTurn()` 事务内对 `sessions.crisis_halted === 1` 的写守卫，确保任何晚于危机清空到达的并发普通轮次均被拒绝，R8 成为不可逆单向终态。

---

## 11. R12 跨会话纵向记忆关闭说明（§3.4）

- `reconstructSessionState()` 固定写入 `tenant: { tenant_id, probe_id, subject_id: null, is_anonymous: true }`；
- `runTurn()` 显式传参 `memory_store: undefined`、`runEscapeToBrief()` 不传入 `memory_store`；
- 数据库层不建跨会话用户画像表，单测显式断言匿名租户配置。

---

## 12. 自动化测试与 §5.1 / PR #6 返工实测结果

已修复根 `package.json` 的 `test:server` / `build:server` 脚本使其先构建 `@iceberg/agent-core`，经 `rm -rf packages/agent-core/dist server/dist && npm run test:server` 验证从零构建独立可过。

以下为 `npm run build && npm run typecheck && npm test && npm run test:evals` 的原样汇总输出（零真实 LLM 调用）：

```text
> @iceberg/agent-core@0.1.0 test
1..97
# tests 97
# suites 0
# pass 97
# fail 0
# cancelled 0
# skipped 0
# todo 0

> @iceberg/server@0.1.0 test
1..23
# tests 23
# suites 0
# pass 23
# fail 0
# cancelled 0
# skipped 0
# todo 0

> iceberg-probe@0.1.0 test:evals
1..15
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

其中 `@iceberg/server` 的 23 项测试包含：
- `db-migrations.test.ts`（8 项）：Node 版本门禁、错误分类、v1/v2/v3 正向/幂等/失败回滚/清理回滚、熵与零明文、审计日志 append-only、三元外键与留存 CHECK、持久路径重启。
- `dialogue-and-quotas.test.ts`（3 项）：多轮上下文重建与纯内存 `runTurn` 等价性 + AES-GCM 密文与过期清理 + R12、三重配额与全局熔断 + `未触底收敛` 优雅收口 + 0-LLM 逃生、v3 三元外键与留存 CHECK。
- `malicious-adversarial-3b.test.ts`（1 项，覆盖 §5.1 全部 6 项攻击向量）：受访者令牌越权、跨会话枚举、Key 金丝雀与显式降级、20 并发锁门控、防代理注入、C 集危机全清空。
- `rework-3b-review-fixes.test.ts`（7 项，逐条复现并验证 PR #6 全部 7 条评审意见）：#5 冲突下无条件危机清空、#7 冲突下逃生/配额收口不假返回 200、#1 v2→v3 存量会话回填与对话推进、#2 吊销即时生效统一 404 及吊销+危机仍清空、#3 10 并发跨会话严格不超支、#4 失败提交仍记账 + 双实例共享租约、#6 持久化密钥缺失/过短启动失败 + `:memory:` 允许回退 + 同密钥跨重启解密。
- `malicious-adversarial.test.ts` & `short-links-and-isolation.test.ts`（4 项）：3a 既有安全边界全量回归。

---

## 13. 手动真实 LLM 端到端验证指南与成本说明

> 真实 OpenRouter 调用**严禁进入自动化单测**；人工联调验证步骤：

1. 配置环境变量（`.env` 已 gitignore，严禁提交）：
   ```bash
   export OPENROUTER_API_KEY="<your-openrouter-key>"
   export ICEBERG_HISTORY_ENCRYPTION_SECRET="$(openssl rand -base64 32)"
   export ICEBERG_GLOBAL_DAILY_COST_CAP_USD="0.50"
   ```
2. 启动服务端：`npm run build && node server/dist/src/index.js`
3. 依次验证：初始化发起人 Key → `POST /api/probes`（`max_turns: 3, max_tokens: 12000`）→ `POST /api/short-links/:token/redeem` → 连续 2 轮 `POST /api/sessions/:id/turns` → `POST /api/sessions/:id/escape` → 发起人 `GET /api/usage`。
4. **预估成本**：默认双模型配置下，一次 2–3 轮手动联调约消耗 `4,000–8,000` tokens，费用约 **$0.02–$0.05 USD**（受 `ICEBERG_GLOBAL_DAILY_COST_CAP_USD="0.50"` 硬上限保护）。

---

## 14. 已知局限与后续演进（面向 Step 3c 与生产部署）

1. **SQLite 单库写锁吞吐天花板**：当前多实例租约（`session_turn_leases`）与全局预留（`global_budget_reservations`）均基于共享 SQLite + WAL + `busy_timeout = 5000`，适用于单机多进程/轻量部署；若未来需要跨主机水平扩展，需平滑迁移至 PostgreSQL（保留完全一致的事务守卫与三元外键语义）。
2. **定时清理调度**：当前已提供 `ServerDatabase.purgeExpiredDialogueHistory()`，生产部署需挂载定时任务周期性触发清理。
3. **3c 待衔接事项**：`iceberg_nodes` 已实时同步且 `share_approved` 默认均为 `0`，`sessions.approved_brief_json` 保持 `NULL`，将在 Step 3c 通过逐节点核准与 PII 复核工作流正式解锁发起人可读视图。
4. **对外文案法务评审（R18）**：`CLOSING_MESSAGES`、免责声明及危机提示文案上线前须经法务与安全团队正式签核。

---

## 15. `kernel_bugs_found`

- **本步（Step 3b）未发现 `@iceberg/agent-core` 的新阻断性 Bug**（`packages/agent-core/src/` 保持 0 字节改动）。
- 既有内核问题 **K-6**（默认快速模型下线静默退化）、**K-2**（生产危机门控默认 `'always'`）与 **K-4**（价目表补齐）已在前置 PR #4（`ba7d2f9`）修复；本步直接复用该基线并通过 `97 / 97` 内核回归与 `15 / 15` 评测回归。
- 顺带记录一个已在 `server/` 侧兼容的内核行为观察（非 Bug）：`runTurn` 内部会在上游 Provider 抛异常时主动捕获并降级到安全模板（`trace.degraded_to_template = true`）而不向外抛错；Step 3b 已在响应中显式透出 `service_degraded: true` 并写入审计日志，确保服务端不静默掩盖降级。

---

## 16. `open_questions`（需要项目负责人拍板的决策项）

以下事项存在多种合理工程/产品取舍，当前已采用保守默认值并标注倾向，请评审/负责人确认：

1. **冷启动单轮预算预留上限（`DEFAULT_ESTIMATED_TURN_COST_USD = 0.05` / `4000 tokens`）是否需要按模型档位动态读取？**
   - *背景*：当日第 0 条记录尚未产生时，系统使用保守默认单轮预估额执行预留；若运营日上限设得非常小（例如 `$0.05`），首轮会串行化至多 1 路并发直至拿到首轮真实耗时/费用。
   - *我的倾向*：保持保守默认值（宁可冷启动少放行一路，也绝不超支），同时保留 `QuotaConfig.estimated_turn_cost_usd` 供运维按模型价格显式覆盖。
2. **发生并发 `state_version` 冲突但真实 LLM 已扣费时，`sessions.tokens_used` 是否应计入该失败轮次消耗？**
   - *背景*：当前 `recordLlmUsage()` 会同时写入 `llm_usage_logs` 并累加 `sessions.tokens_used`（防止恶意并发绕过单会话 Token 上限白嫖），但 `sessions.turn_count` 保持不变。
   - *我的倾向*：保持累加 `sessions.tokens_used`（反滥用优先），因为正常单用户串行使用不会触发版本冲突，只有并发重放才会命中。
3. **密钥轮换机制（`ICEBERG_HISTORY_ENCRYPTION_SECRET`）是否需要在 Step 3c 前支持双密钥解密过渡？**
   - *背景*：当前静态加密格式已带版本前缀 `v1:<iv>:<tag>:<ct>`，但仅加载单一环境变量密钥；由于原始对话历史默认 24 小时后自动清理，24h 窗口内轮换密钥会导致少量在途活跃会话重建失败。
   - *我的倾向*：Step 3b 维持单密钥 + 24h 短期留存；若生产需要零中断轮换，可在后续增加 `ICEBERG_HISTORY_ENCRYPTION_PREVIOUS_SECRET` 仅用于解密旧密文、写回时自动重加密为新密钥。
4. **收口路径（逃生开关 / 配额耗尽）遇到 `state_version` 冲突时，客户端策略是否确认维持 `409` 显式重试而非服务端内部自动 reload 重试？**
   - *我的倾向*：维持 `409` 显式冲突（避免服务端在不知情的情况下把刚刚被并发更新或触发危机的会话强行覆写为 `completed`），由前端提示并重新拉取会话状态。
