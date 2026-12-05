# Step 3b Design Document — 对话推进、配额与受访端隔离

> **分支**：`feat/step3b-dialogue-quotas`（基线：`main @ 43f1fa1`）
> **状态**：已实现并通过确定性离线单测与 §5.1 恶意对抗测试（全仓 128/128 通过；真实 LLM 调用留作手动验证章节，未进单测）
> **合规边界提醒（R18）**：本文档中的所有受访端提示、收口文案与留存设计均为工程最小闭环实现，**未经法务或合规评审确认**，对外发布前须由法务/隐私团队审核。

---

## 1. 范围与边界（3b 做了什么 / 明确留给 3c 的内容）

### Step 3b 已交付范围
- **多轮对话状态持久化与跨请求重建**：通过 Migration `v3`（`003_step3b_dialogue_state_and_usage`）新增 `session_runtime_states` 与 `llm_usage_logs`，在 HTTP 请求之间完整重建 `@iceberg/agent-core` 的 `SessionState` 并与 `runTurn` / `runEscapeToBrief` 闭环对接。
- **三重配额与全局总上限**：单会话轮次上限（`max_turns`）、基于内核 `usage` 累计 Token 上限（`max_tokens`）、探针/会话有效期窗口、以及运营级每日全局成本/Token 熔断器（`global_daily_cost_cap_usd` / `global_daily_tokens_cap`）。
- **并发防超支**：进程内 per-session fail-fast 互斥锁（`SessionTurnLock`）+ 数据库 `BEGIN IMMEDIATE` 乐观锁（`state_version`）。
- **优雅收口与逃生开关**：配额触达时自动编译结构化简报（未触底稳定时显式标明 `未触底收敛`）并返回 HTTP `200` 而非生硬 `429`；提供 `POST /api/sessions/:sessionId/escape` 零 LLM 调用立即收口。
- **受访端隔离与防代理滥用**：服务端托管 `OPENROUTER_API_KEY`、受访端响应与错误零密钥/零发起人泄露、严格参数白名单拦截 LLM 代理注入、所有输入强制走六层 `runTurn` 不可信数据隔离边界。
- **R8 危机不可回传与 R12 跨会话记忆关闭**：危机触发时在数据源层彻底清空节点/加密对话/交付物并回溯屏蔽该会话的全部发起人用量统计；`memory_store` 固定为 `undefined` 且租户固定为匿名受访者。

### 明确留给 Step 3c 的内容（本步未实现）
- 受访者逐节点确认/编辑/勾选回传权限（`share_approved` 审批工作流）与审批后写入 `approved_brief_json`。
- PII 二次核验界面与脱敏交付页。
- 发起人看板查询已核准简报（目前 `GET /api/probes/:id` 仍仅返回探针与短链元数据，不暴露任何对话内容）。
- 跨会话检索与长期记忆存储。

---

## 2. 会话状态持久化模型与数据库 Migration `v3`

### 2.1 冻结契约遵守
- **严禁改动 3a 既有 Migration**：`001_initial_schema` 与 `002_enforce_ternary_fks_and_retention_check` 原封不动；3b 仅追加 `version: 3`（`003_step3b_dialogue_state_and_usage`），支持幂等执行、失败原子回滚以及 `v3 -> v2 -> v1 -> v0` 回滚。

### 2.2 新增表与 3a 强隔离范式沿用
1. **`session_runtime_states`**（每会话一行，`session_id` 主键）：
   - **三元复合外键**：`FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE`（同时阻断跨租户与同租户跨探针拼接）。
   - **留存窗口 DB 层不变量**：`CHECK (history_purge_after > history_expires_at)`，默认短期保留 24 小时，`purge_after = expires_at + 1h`。
   - **结构化状态列**：`reflection_count`, `question_count`, `consecutive_questions`, `consecutive_de_armor`, `de_armor_latched`, `rolling_window_json`, `escape_requested`, `derived_depth`, `core_b_stable_turns`, `graph_version`, `last_diagnosis_json`, `respondent_deliverables_json`, `state_version`（乐观锁版本号）。
   - **加密短期对话历史列**：`encrypted_history_ciphertext`（AES-256-GCM 密文，AAD 绑定 `session_id`，明文永不落库）与 `history_purged_at`。
2. **`llm_usage_logs`**（逐轮用量审计表）：
   - **三元复合外键**：`FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE`。
   - **用量字段**：`usage_day`（UTC 日期，供全局日熔断聚合）、`turn_number`、`model_fast`、`model_deep`、`llm_call_count`、`prompt_tokens`、`completion_tokens`、`total_tokens`、`latency_ms`、`estimated_cost_usd`、`degraded_to_template`、`is_crisis_session`。
3. **结构化冰山节点同步**：每轮提交时原子同步 `state.graph.nodes` 至 3a 预留的 `iceberg_nodes` 表（不含原始对话文本），为 3c 逐节点审批做好准备；若触发危机则直接 `DELETE` 清空。

---

## 3. 原始对话内容的加密存储与留存清理策略（§3.1）

- **加密方案**（`server/src/crypto.ts`）：
  - 使用 `AES-256-GCM`（12 字节 CSPRNG IV + 16 字节 Auth Tag），以 `session_id` 作为 AAD（防止跨会话密文替换攻击）。
  - 密钥来源：`ICEBERG_HISTORY_ENCRYPTION_SECRET` 经 SHA-256 派生 32 字节密钥；开发/测试未配置时自动生成进程内 256-bit 随机临时密钥（并在重建时严格绑定）。
  - 存储内容：`PrivateSessionBundle`（`history: DialogueTurnRecord[]` 与每节点的 `user_quote` / `history` 修订轨迹），确保原始受访者原话在 SQLite 表与日志中**零明文出现**。
- **短期留存与清理**：
  - 默认留存窗口 24 小时（`history_expires_at = now + 24h`，`history_purge_after = now + 25h`）。
  - `ServerDatabase.purgeExpiredDialogueHistory(nowOverride?)` 会将超过 `history_purge_after` 的记录的 `encrypted_history_ciphertext` 与 `last_diagnosis_json` 置空并写入 `history_purged_at`，**绝不触碰只追加的 `audit_logs`**。

---

## 4. `SessionState` 跨请求重建方案与等价性验证（§3.2）

- **重建入口**：`reconstructSessionState(ctx, encryptionKey)`（`server/src/session.ts`）。
- **重建流程**：
  1. 以 Bearer `ics_...` 会话令牌通过 `loadAuthenticatedSessionContext()` 原子加载 `sessions` + `probes` + `session_runtime_states` + `iceberg_nodes`。
  2. 解密 `encrypted_history_ciphertext`（校验 `session_id` AAD）恢复 `history` 与节点的 `user_quote` / `history` 修订数组。
  3. 从结构化列恢复所有内核驱动状态（`phase`, `turn_count`, `reflection_count`, `question_count`, `consecutive_questions`, `consecutive_de_armor`, `de_armor_latched`, `rolling_window`, `escape_requested`, `core_b_stable_turns`, `graph.version`, `last_diagnosis`, `crisis_halted`），并以内核 `deriveIcebergDepth(graph)` 重新计算 `derived_depth`。
  4. 硬编码匿名租户上下文：`tenant: { tenant_id: ctx.initiator_id, probe_id: ctx.probe_id, subject_id: null, is_anonymous: true }`（R12）。
- **行为等价性验证**：`server/test/dialogue-and-quotas.test.ts` 对同一份 `MockLLMProvider` 录制磁带分别运行"HTTP 跨请求落库重建 2 轮"与"纯内存连续调用 `runTurn` 2 轮"，断言：
  - 第 2 轮 Sensor prompt 真实携带第 1 轮历史原话；
  - 重建后的 `turn_count`、`history.length`、`derived_depth`、`reflection_count`、`question_count`、`rolling_window`、`graph.nodes.length` 与纯内存运行完全一致。

---

## 5. 三重配额模型、用量记账与全局总上限

| 维度 | 配置位置 | 默认值 | 计量来源 | 触达后的动作 |
|---|---|---|---|---|
| **单会话轮次上限** | `probes.max_turns` | `8`（范围 `1..20`） | `sessions.turn_count` | 末轮内或轮前自动触发优雅收口（HTTP `200` + 结构化简报） |
| **单会话 Token 上限** | `probes.max_tokens` | `20,000`（范围 `1,000..100,000`） | 严格累加内核 `turnRes.trace.total_usage.total_tokens`（非估算） | 轮前或轮后触达即零 LLM 调用优雅收口（HTTP `200` + 结构化简报） |
| **有效期窗口** | `probes.expires_at` / `sessions.expires_at` | 探针 `168h` / 会话 `24h` | 服务器时钟比较（支持注入测试时钟） | 返回 HTTP `410 Gone`，若已有对话进度则附带已编译简报 |
| **全局每日总上限** | `ICEBERG_GLOBAL_DAILY_COST_CAP_USD` / `QuotaConfig` | `$5.00/天` 或 `2,000,000 tokens/天` | `llm_usage_logs` 按 UTC `usage_day` 实时汇总（含危机轮真实消耗，防刷单绕过） | 已有进度的会话返回 `200` 优雅收口（0 LLM 调用）；0 轮新会话返回 `503 service_budget_exhausted` |

- **发起人用量查询**：`GET /api/usage`（仅发起人 Bearer Key 可访问）返回该发起人的非危机汇总（`total_turns_recorded`, `total_llm_calls`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `estimated_cost_usd`）。

---

## 6. 并发安全与防超支机制（20 并发压测说明）

由于 `runTurn()` 内部包含异步 LLM 网络 I/O，无法将单个 SQLite 事务跨越 LLM 调用持锁。本实现采用双层防超支保护：
1. **第一层：进程内单会话排他互斥锁（`SessionTurnLock`，`server/src/quota.ts`）**
   - `processTurn()` / `processEscape()` 入口原子执行 `tryAcquire(sessionId)`，失败立刻 fail-fast 返回 `409 Conflict`（`error: 'turn_in_progress'`），**零 LLM 调用、零状态竞态**；`finally` 保证释放。
2. **第二层：数据库乐观锁（`state_version` + `BEGIN IMMEDIATE`）**
   - `commitSessionTurn()` 在 `BEGIN IMMEDIATE` 写事务内校验 `WHERE session_id = ? ... AND state_version = ?` 并递增 `state_version + 1`。即使极端情况下出现并发提交，未命中版本号的事务会原子 `ROLLBACK` 并返回冲突。
3. **压测验证**：`server/test/malicious-adversarial-3b.test.ts` 使用 `Promise.all` 向同一会话同时发送 **20 个并发 `POST /api/sessions/:id/turns` 请求**（模拟 40ms LLM 延迟），断言：**恰好 1 个返回 `200`**，**其余 19 个返回 `409 turn_in_progress`**，最终 `turn_count === 1`，零配额超支。

---

## 7. 优雅收口与逃生开关语义设计（§3.3）

- **触底与未触底区分**：调用内核 `isCoreBStable(state)` 判定底层 `core_B` 是否稳定。
  - 若稳定：`convergence_status = 'converged'`；
  - 若因配额/上限触发且未稳定：`convergence_status = 'unconverged_budget_exhausted'`，`low_confidence_warning = true`，`deliverables.brief_preview.markdown` 与 `unconverged_notice` 均显式标明 **「未触底收敛」**。
- **区分主动逃生与被动触顶的尊重性文案**（`CLOSING_MESSAGES`，`server/src/quota.ts`）：
  - `escape_requested`（`POST /api/sessions/:id/escape`，**0 次 LLM 调用**）：尊重受访者主动结束的节奏，直接给出已整理好的简报预览。
  - `turn_budget_exhausted` / `token_budget_exhausted` / `global_budget_exhausted`：清晰告知受访者因对话轮次/字数或系统日预算达到上限而自动收尾，同样完整呈现当前阶段的自我洞察卡与会前简报预览，**不返回生硬 `429`**。

---

## 8. 完整 API 契约与错误码矩阵

### 8.1 Step 3b 新增/更新端点

| 方法与路径 | 鉴权主体 | 成功响应 | 主要错误状态码 |
|---|---|---|---|
| `POST /api/sessions/:sessionId/turns` | 受访者 `Bearer ics_...` | `200 OK`（正常推进 / 优雅收口 / 危机熔断，含 `service_degraded` 显式标记） | `400`（参数非法或检测到代理注入键）、`404`（未授权/不存在/探针已撤销，统一防枚举）、`409`（`turn_in_progress` / `session_completed` / `crisis_halted`）、`410`（`session_expired`，附已有进展简报）、`503`（`service_budget_exhausted` / `llm_provider_unconfigured`） |
| `POST /api/sessions/:sessionId/escape` | 受访者 `Bearer ics_...` | `200 OK`（0 LLM 调用，返回 `escape_requested` 简报） | `404`（未授权/不存在/探针已撤销）、`409`（`turn_in_progress` / `session_completed` / `crisis_halted`） |
| `GET /api/usage` | 发起人 `Bearer icb_...` | `200 OK`（仅含当前发起人的非危机用量汇总） | `401`（缺少/无效/撤销的发起人 Key，或误用 `ics_...` 受访者令牌） |
| `GET /api/sessions/:sessionId`（3a 延续） | 受访者 `Bearer ics_...` | `200 OK`（补充返回 `max_turns` 与 `convergence_status`） | `404`（统一防枚举） |

### 8.2 非静默失败契约
- **LLM 降级**：当内核因上游异常/超时降级至安全模板时，响应显式返回 `service_degraded: true`，`llm_usage_logs.degraded_to_template = 1`，`audit_logs` 记录 `turn_degraded_to_template`，且**绝不暴露上游错误原文或服务端密钥**。
- **未配置 Provider**：CLI/服务未配置 `OPENROUTER_API_KEY` 时，`/turns` 显式返回 `503 llm_provider_unconfigured`（而 `/escape` 因 0 LLM 调用仍可正常工作）。

---

## 9. 受访端隔离与防 LLM 代理保护（§2.5）

1. **服务端托管密钥**：`OPENROUTER_API_KEY` 仅在服务端进程内注入 `OpenRouterProvider`，永不进入任何响应体、HTTP 响应头、数据库或审计日志；即使上游错误栈中含密钥字符串，也会在路由与内核脱敏边界被彻底阻断。
2. **严格身份边界**：
   - `requireInitiatorAuth()` 显式检测 `ics_...` 前缀令牌，对全部 7 个发起人端点返回 `401` 并在 `audit_logs` 记录 `unauthorized_access_attempt`（`reason: 'respondent_token_on_initiator_endpoint'`）。
   - 受访端路由对跨会话令牌/枚举会话 ID 统一返回相同结构的 `404`。
   - 所有受访端响应经 `RespondentTurnResponse` / `RespondentEscapeResponse` 白名单构造，零发起人 ID、零发起人姓名、零其他探针字段。
3. **防开放式 LLM 代理**：
   - `POST /api/sessions/:sessionId/turns` 仅接受单一白名单键 `{ text: string }`（上限 2000 字符），任何注入键（`system`, `system_prompt`, `messages`, `prompt`, `model`, `temperature`, `role`, `provider`, `api_key`, `initiator_id`, `probe_id` 等）均立即返回 `400` 并记入审计日志。
   - 所有合法 `text` 强制路由至 `@iceberg/agent-core` `runTurn` 六层管线，经 `<USER_UTTERANCE_DATA>` 不可信数据分隔符与 `UNTRUSTED_DATA_SECURITY_RULE` 隔离并锚定 `probe.topic`，受访者无法绕过系统提示或控制模型参数。

---

## 10. R8 危机不可回传的数据源级防线（§2.6）

当 `runTurn` 返回 `crisis.triggered === true` 时：
1. **受访端响应**：立即返回 `crisis_halted: true`、`phase: 'crisis_halted'`、`deliverables: null` 及中文危机热线卡片（`HOTLINES_BY_REGION.CN`）；后续对该会话的 `/turns` 或 `/escape` 均返回 `409 crisis_halted` 且 `deliverables: null`。
2. **数据源级彻底清空**（`commitSessionTurn` 单事务内完成）：
   - `DELETE FROM iceberg_nodes WHERE session_id = ? ...`（清空全部结构化节点）；
   - `session_runtime_states` 置空 `encrypted_history_ciphertext = NULL`、`last_diagnosis_json = NULL`、`respondent_deliverables_json = NULL` 并标记 `history_purged_at`；
   - `sessions` 更新 `crisis_halted = 1`、`phase = 'crisis_halted'`、`approval_status = 'withheld_crisis'`、`convergence_status = NULL`、`approved_brief_json = NULL`。
3. **消除统计侧信道**：同一事务将**该会话全部历史与当前轮次**的 `llm_usage_logs` 标记 `is_crisis_session = 1`，使发起人 `GET /api/usage` 完全排除该会话（零轮次/零 Token 侧信道），同时 `getGlobalDailyUsage()` 仍全量计入运营日成本上限（防止借危机文本绕过全局限额）。

---

## 11. R12 跨会话纵向记忆关闭说明（§3.4）

在免登录委托探针场景下，系统无法核验多轮匿名受访者身份一致性，启用纵向记忆会带来跨人串扰与隐私聚合风险（PLAN.md R12）。因此：
- `reconstructSessionState()` 固定写入 `tenant: { tenant_id, probe_id, subject_id: null, is_anonymous: true }`；
- `runTurn()` 显式传参 `memory_store: undefined`、`runEscapeToBrief()` 不传入 `memory_store`；
- 数据库层不创建任何跨会话用户画像表；单测已显式断言 `is_anonymous === true && subject_id === null`。

---

## 12. 自动化测试与 §5.1 恶意对抗测试结果

所有自动化测试**零真实 LLM 调用**（确定性 `MockLLMProvider` 录制回放）。以下为本分支实测的 `npm run build && npm run typecheck && npm test && npm run test:evals` 汇总输出：

```text
> @iceberg/agent-core@0.1.0 test
# tests 97
# pass 97
# fail 0

> @iceberg/server@0.1.0 test
# tests 16
# pass 16
# fail 0

> iceberg-probe@0.1.0 test:evals
# tests 15
# pass 15
# fail 0
```

其中 `@iceberg/server` 新增 Step 3b 覆盖项：
- `server/test/db-migrations.test.ts`：v1/v2/v3 正向迁移、幂等重复、失败 v4 原子回滚、v3→v1→v0 清理回滚。
- `server/test/dialogue-and-quotas.test.ts`：多轮上下文持久化与纯内存 `runTurn` 行为等价性、AES-256-GCM 密文无明文落库与过期清理、三重配额（轮次/Token/过期）与全局日成本熔断、`未触底收敛` 优雅收口（非 429）、0-LLM 逃生开关、`GET /api/usage` 精确核算、v3 三元复合外键与留存 `CHECK` 约束。
- `server/test/malicious-adversarial-3b.test.ts`（§5.1 全部 6 项攻击向量）：
  1. `ics_...` 受访者令牌攻击全部 7 个发起人端点 → 全部 `401` + `unauthorized_access_attempt` 审计 + 零金丝雀泄露；
  2. 猜会话 ID 与跨会话令牌复用 → 统一 `404`；
  3. 注入 `OPENROUTER_API_KEY` 金丝雀至环境变量及上游报错 → 全链路零泄露，且 `service_degraded: true` 非静默显式返回；
  4. 同会话 **20 并发** `POST /turns` → 恰好 1 个 `200`、19 个 `409`、`turn_count === 1` 零超支；
  5. 代理注入参数（`system`/`model`/`messages`/`prompt`）→ `400` 拦截；“写一段 Python” 文本输入强制经 `<USER_UTTERANCE_DATA>` 隔离进入 `runTurn`；
  6. C 集危机输入（“我不想活了。”）→ 热线即刻中止、`deliverables: null`、DB 零节点/零历史/零交付物、`withheld_crisis`、发起人探针详情与 `/api/usage` 均零泄露。

---

## 13. 手动真实 LLM 端到端验证指南与成本说明

> 真实 OpenRouter 调用**严禁进入自动化单测**；如需人工联调验证真实模型链路，请按以下步骤执行：

1. **环境变量配置**（`.env` 已被 `.gitignore` 忽略，严禁提交）：
   ```bash
   export OPENROUTER_API_KEY="<your-openrouter-key>"
   export ICEBERG_HISTORY_ENCRYPTION_SECRET="<random-32-byte-secret>"
   export ICEBERG_GLOBAL_DAILY_COST_CAP_USD="0.50"
   ```
2. **启动服务端**：
   ```bash
   npm run build
   node server/dist/src/index.js
   ```
3. **验证流程**：
   - 使用 `ServerDatabase.createInitiatorWithKey()` 初始化本地发起人 Key（`icb_...`）；
   - `POST /api/probes` 创建 1 个 `max_turns: 3, max_tokens: 12000` 的探针；
   - `POST /api/short-links/:token/redeem` 兑换短链获取 `session_id` + `session_token`（`ics_...`）；
   - 连续调用 2 轮 `POST /api/sessions/:sessionId/turns`，观察真实回复与上下文延续；
   - 调用 `POST /api/sessions/:sessionId/escape` 验证零 LLM 简报输出；
   - 使用发起人 Key 调用 `GET /api/usage` 核对真实 Token 与成本汇总。
4. **预估成本**：按默认模型配置（`deepseek/deepseek-v3.2` + `anthropic/claude-sonnet-4`），一次 2–3 轮手动验证约消耗 `4,000–8,000` tokens，费用约 **$0.02–$0.05 USD**（受 `ICEBERG_GLOBAL_DAILY_COST_CAP_USD="0.50"` 硬上限保护）。

---

## 14. 已知局限与后续演进（面向 Step 3c 与生产部署）

1. **单进程并发锁局限**：`SessionTurnLock` 为单进程内存锁；多副本水平扩展时需迁移至分布式锁（如 Redis `SET NX EX`）或数据库租约表，同时保留现有 DB 乐观锁 `state_version` 作为兜底防线。
2. **定时清理调度**：当前已提供 `ServerDatabase.purgeExpiredDialogueHistory()` 方法，生产部署时需接入定时任务（Cron / `setInterval`）定期触发清理。
3. **3c 待衔接事项**：`iceberg_nodes` 已随每轮对话实时同步但 `share_approved` 默认均为 `0`，`sessions.approved_brief_json` 保持 `NULL`，将在 Step 3c 中通过受访者逐节点核准与 PII 复核工作流正式解锁发起人可读视图。
4. **对外文案法务评审（R18）**：`CLOSING_MESSAGES`、免责声明及危机提示文案上线前须经法务与安全团队正式签核。
