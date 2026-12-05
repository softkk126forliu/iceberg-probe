# Step 3c Design Document — 受访者核准、脱敏交付与发起人看板

> **分支**：`feat/step3c-approval-delivery-board`（基线：`main @ ea3faef`，依赖 Step 3a + Step 3b 已合并）
> **状态**：已实现并通过确定性离线单测与 §5.1 全部 9 项恶意对抗测试（全仓 **141 / 141** 通过；单测零真实 LLM 调用）
> **合规边界提醒（R18）**：本文档中的知情同意文案、职场委托提示、数据留存与跨境说明均为工程最小闭环实现，**未经法务或合规评审确认（`legal_review_status: 'pending_legal_review'`）**，对外发布前须由法务与隐私团队审核签核。

---

## 1. 核准流程：状态机、转换条件与原子性保证（§3.1）

### 1.1 状态机图

```text
                    +------------------------------------------+
                    |                withheld_crisis           |
                    |  (R8 不可逆终态: crisis_halted=1, 全清空) |
                    +------------------------------------------+
                                         ^
                                         | 任意时刻触发危机 (scrubSessionForCrisis)
                                         |
  [初始/对话中]                          |
+--------------+  PII 命中且未确认 /     +--------------------+
|  unapproved  | ----------------------> | pending_pii_review |
| (默认全不核准)|  护栏复检未通过 (422)   | (approved_brief=NULL)
+--------------+                         +--------------------+
    ^      |                                       |
    |      | 显式同意 + 逐节点决策 +               | 受访者检视脱敏预览后
    |      | 无未确认 PII + 护栏通过 +             | 传 confirm_pii_redactions=true
    |      | (职场探针须二次确认)                  | 且护栏通过 (200)
    |      v                                       v
    |    +-----------------------------------------------+
    +----|                   approved                    |
 撤回核准 | (单事务原子写入 nodes + revisions +           |
 (200)   |  approved_brief_json + deliveries)            |
 或到期   +-----------------------------------------------+
 清理
```

### 1.2 转换条件与粒度
- **粒度选择：逐节点决策 + 整份原子提交**。受访者通过 `GET /api/sessions/:sessionId/approval` 查看每个节点（`surface_A` / `defense_shell` / `assumption` / `tension` / `core_B`），对每个节点做改写（`edited_label` → `status='edited'`, `source='user_edit'`, `version += 1`，写入 `node_edit_revisions` 实现 R16）或隐藏（`share_approved: false`；未显式列出的节点一律默认 `false`），最后通过 `POST /api/sessions/:sessionId/approval` 提交整份决策。
- **原子性保证**：
  1. 复用 3b 的三层并发防线：`SessionTurnLock`（在 `createIcebergServer()` 中由对话服务与核准服务**共享同一实例**，杜绝同会话对话推进与核准提交竞态）+ `session_turn_leases`（跨实例 DB 租约）+ `session_runtime_states.state_version` 乐观锁。
  2. `ServerDatabase.commitAtomicApproval()` 在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内校验 `probes.status === 'active'`、`probes.expires_at > now`、`sessions.crisis_halted === 0`、`sessions.approval_status !== 'withheld_crisis'`、`sessions.expires_at > now` 与 `state_version`，随后一次性完成：重置/更新 `iceberg_nodes` → 插入 `node_edit_revisions` → 写入 `sessions.approval_status = 'approved'` 与 `approved_brief_json` → Upsert `approved_brief_deliveries` → 递增 `state_version`。
  3. 任何失败立即 `ROLLBACK`，并发读请求永远只会看到"未核准（统一 `404`）"或"完整已核准（`200`）"，**不存在部分节点已核准或半成品简报可见的中间态**。

### 1.3 Migration `v4`（`004_step3c_approval_and_delivery`）
严格遵守冻结契约，**未改动 `v1`、`v2`、`v3`**，仅追加 `v4` 新增两张表并沿用 3a/3b 的三元复合外键与留存 `CHECK` 范式：
- `node_edit_revisions`：`FOREIGN KEY (session_id, probe_id, initiator_id) REFERENCES sessions(id, probe_id, initiator_id) ON DELETE CASCADE`（R16 版本修订轨迹）。
- `approved_brief_deliveries`：三元复合外键 + `CHECK (purge_after > expires_at)`（交付生命周期、知情同意版本、职场二次确认标记、撤回时间与留存清理窗口）。

---

## 2. 脱敏时机与理由：选择选项 A（所见即所得，§3.2）

- **选择：选项 A —— 受访者核准前即完成 PII 脱敏、原话剥离与 R10 中性化**。
- **实现**：`POST /api/sessions/:sessionId/approval/preview` 与 `POST /api/sessions/:sessionId/approval` 调用**完全相同的** `compileAndVerifyDelegatedBrief()`（`server/src/delivery.ts`）。单测已逐字节断言 `preview === approved_brief`。
- **理由**：知情同意的前提是受访者准确知道"发给发起人的究竟是什么"。若选选项 B（核准后脱敏），受访者无法核验自动脱敏是否漏掉关键人名/地点或是否改变了原意，违背定义权与知情回传原则。

---

## 3. PII 检测与护栏方案（§3.3，R6 / R8）

### 3.1 实现方式与零降级依赖
- **纯确定性多层规则管线（不依赖 LLM 作为唯一防线）**：零外部 API 依赖，无网络超时或模型下线降级盲区。
- **四层纵深处理**（`server/src/delivery.ts`）：
  1. **原话引用剥离（`user_quote` 硬排除）**：`user_quote` 字段**永远不进入**简报编译输入（传给内核前硬置 `''`，`history` 硬置 `[]`）；同时扫描受访者手改后的 `label`，若包含 ≥12 字引号原话或 ≥10 字与原始对话高度重合的片段，自动替换为去标识化转述并计入 `verbatim_quote` 命中。
  2. **调用 `@iceberg/agent-core` `redactPII()`**：覆盖身份证号、邮箱、手机号/座机、机构后缀、带称谓姓氏、上下文人名/英文机构与 `known_names`/`known_companies`。
  3. **服务端扩展 PII 规则层**：补充覆盖微信号/QQ/钉钉/Slack 账号、工号、自我介绍姓名（`我叫XXX`/`我是XXX`）、角色上下文姓名、英文全名、常见知名大厂名与机构后缀、以及**具体物理地址与省市区/大厦/园区/楼层**（`[某地点]`）。
  4. **强制过护栏（R6 不可绕过）**：每个委托简报都实际调用 `@iceberg/agent-core` 的 `compileDeliverables()`、`approveBriefAfterPIIReview()` 与 `checkBriefGuardrails(markdown)`，再叠加服务端终稿残留临床标签正则与残留 PII 复检。

### 3.2 漏检 vs 误杀取向与 `pending_pii_review` 门禁
- **取向：宁可误杀，绝不漏检（Fail-Closed）**。
  - 理由：在委托场景（尤其职场）下，一次 PII 漏检导致的匿名身份暴露是**不可逆伤害**；而一次误杀仅要求受访者查看已脱敏预览并决定改写或显式确认。
- **状态流转**：只要检测到任何 PII 命中或原话重叠，且请求未显式传 `confirm_pii_redactions: true`，服务端立即调用 `savePendingPiiReview()` 将 `sessions.approval_status` 置为 `'pending_pii_review'`（保持 `approved_brief_json = NULL`），返回 **HTTP `422` (`error: 'pii_review_required'`)** 及脱敏后的 WYSIWYG 预览；若护栏复检仍不通过则返回 **HTTP `422` (`error: 'guardrail_rejected'`)**，绝不静默放行。

---

## 4. 撤回核准语义（§3.4）

- **接口**：`POST /api/sessions/:sessionId/approval/withdraw`（受访者 Bearer `ics_...`）。
- **原子状态变更**（`withdrawSessionApproval()`）：
  - `sessions.approval_status = 'unapproved'`、`sessions.approved_brief_json = NULL`；
  - `iceberg_nodes.share_approved = 0`；
  - `approved_brief_deliveries.status = 'withdrawn'`、`withdrawn_at = now`；
  - `session_runtime_states.state_version += 1`。
- **即时不可见与防缓存**：所有发起人响应均强制带 `Cache-Control: no-store, no-cache, must-revalidate`；撤回后 `GET /api/probes/:id/brief` 立即返回统一 `404`，`GET /api/dashboard/probes` 立即退回 `in_progress`（`梳理中`），`GET /api/dashboard/search` 立即剔除。
- **同意主权保障**：即使发起人在受访者核准后吊销了探针，只要仍在有效期内且非危机熔断会话，受访者仍可撤回核准，防止发起人借吊销探针“锁死”已核准内容。
- **历史查阅与审计留痕**：发起人此前查阅行为已由不可篡改的 append-only `audit_logs`（`reason: 'dashboard_brief_read'`）留痕；撤回动作本身记为 `session_access`（`reason: 'approval_withdrawn'`），但内容本身立即不可再读。超过留存期（`purge_after`）后，到期清理（`purgeExpiredApprovedDeliveries()`）同样会将交付物置空并标记 `status='purged'`，不触碰 `audit_logs`。

---

## 5. 简报存储 Schema：`approved_brief_json`（§3.5）

`sessions.approved_brief_json` 仅存严格白名单结构 `ApprovedBriefPayload`（`server/src/types.ts`）：

```json
{
  "schema_version": 1,
  "topic": "string (已脱敏)",
  "convergence_status": "converged | escape_requested | unconverged_budget_exhausted",
  "low_confidence_warning": true,
  "core_demands": [{ "label": "string", "confidence": 85 }],
  "background_assumptions": ["string"],
  "unresolved_tensions": ["string"],
  "communication_notes": ["string (仅当 defense_shell 经逐条核准后以中性沟通建议输出)"],
  "markdown": "string (过 R6 护栏校验的渲染终稿)",
  "disclaimer": "string (NON_MEDICAL_DISCLAIMER)"
}
```

**明确禁止写入的字段**：原始对话历史、`user_quote`、内部 `node_key`/`node.id`、总节点数、隐藏节点数、编辑版本号 `version`、节点来源 `source`、PII 脱敏命中计数。

---

## 6. 熔断会话隔离论证（§3.6，继承 R8）

1. **数据源头已清空**：3b 的 `scrubSessionForCrisis()` 无条件删除 `iceberg_nodes`、清空 `encrypted_history_ciphertext`/`respondent_deliverables_json`/`last_diagnosis_json`/`approved_brief_json` 并置 `crisis_halted = 1` + `approval_status = 'withheld_crisis'`；3c 同步扩展其在 `v4` 下同时清空 `node_edit_revisions` 与 `approved_brief_deliveries`。
2. **所有核准路径均不可达**：`SessionApprovalService` 的全部 4 个入口（`getApprovalState`、`previewApproval`、`submitApproval`、`withdrawApproval`）及 DB 层 `savePendingPiiReview()`、`commitAtomicApproval()`、`withdrawSessionApproval()` 在 `BEGIN IMMEDIATE` 事务内均硬校验 `crisis_halted === 0 && approval_status !== 'withheld_crisis'`，触发即返回 `409 crisis_halted`（`deliverables: null`）。
3. **发起人看板不暴露危机事实**：`listDashboardProbes()` 对未核准、撤回、待审核与 `withheld_crisis` 会话均统一映射为 `progress_status: 'in_progress'`（`梳理中`）、`has_approved_brief: false`，不出现任何 `crisis` / `withheld` / `危机` 字样；`getApprovedBriefForProbe()` 返回与不存在探针逐字节一致的统一 `404`。

---

## 7. 未核准前草稿不可见论证

- **数据层**：未核准（`unapproved`）与待隐私复核（`pending_pii_review`）状态下，`sessions.approved_brief_json` 始终为 `NULL`，且 `approved_brief_deliveries` 无 `status='active'` 记录。
- **查询层**：`ScopedInitiatorRepo.getApprovedBriefForProbe()` 与 `searchApprovedBriefs()` 强制 `WHERE s.crisis_halted = 0 AND s.approval_status = 'approved' AND s.approved_brief_json IS NOT NULL AND d.status = 'active' AND d.purge_after > ?`；3a 既有 `GET /api/probes` 与 `GET /api/probes/:id` 仅查询 `probes` 与 `short_links` 表，永不关联 `sessions` 或 `iceberg_nodes`。
- **响应层**：对未核准探针请求 `GET /api/probes/:id/brief` 直接走 `sendUniformNotFound(res)` 返回统一 `404`（不是打码展示），与不存在或他人探针逐字节一致。

---

## 8. 隐藏节点不泄露论证（含存在性侧信道）

- `compileAndVerifyDelegatedBrief()` 在编译入口即执行 `approved_nodes.filter(n => n.share_approved === true && n.status !== 'rejected')`，被隐藏与未勾选节点**从未进入**简报编译器、Markdown 渲染器或数据库 `approved_brief_json`。
- 传给 `@iceberg/agent-core` 编译器的节点 ID 被归一化为连续的 `approved_1 .. approved_k`，且最终写入 `approved_brief_json` 的 `ApprovedBriefPayload` **完全不包含节点 ID、节点总数、隐藏数、编辑版本号或脱敏计数**。
- `server/test/approval-delivery-board.test.ts` 已对"含 2 个隐藏节点"与"无隐藏节点"两个会话的发起人侧 `brief` 响应进行 `JSON.stringify` 逐字节比对，断言 **100% 字节一致**。

---

## 9. 人格化标签处理（R10）

- `GET /api/sessions/:sessionId/approval` 对每个 `defense_shell` 节点附加显式 `r10_notice`，默认 `share_approved = false`（隐藏）。
- 只有当受访者显式为该 `defense_shell` 节点提交 `share_approved: true` 时，`formatApprovedDefenseShellAsNeutralTip()` 才将其转写为「沟通协作参考（经受访者核准）：在触及「...」相关议题时，建议先对齐事实与边界，留出充分澄清空间」，同时 `neutralizeClinicalAndLabelingText()` 清洗所有准临床/人格标签词（`回避型`、`讨好型`、`指责姿态`、`超理智`、`打岔型`、`防御姿态`、`敏感点`、`依恋类型`、`defense_stance` 等）并经终稿护栏正则复检。

---

## 10. 看板鉴权与归属校验论证（R13）

- 全部 3 个发起人看板端点（`GET /api/dashboard/probes`、`GET /api/probes/:probeId/brief`、`GET /api/dashboard/search`）均通过 `requireInitiatorAuth()` 校验 `Authorization: Bearer icb_...`（SHA-256 + `timingSafeEqual`）；受访者 `ics_...` 令牌访问一律返回 `401` 并在 `audit_logs` 记入 `unauthorized_access_attempt`（`reason: 'respondent_token_on_initiator_endpoint'`）。
- 全部数据查询通过 `db.forInitiator(auth.initiator_id)` 构造租户绑定仓储，强制绑定 `WHERE initiator_id = ?`。
- 发起人 A 访问发起人 B 的探针简报返回与不存在探针逐字节一致的 `404`，同时在 `audit_logs` 记录 `unauthorized_access_attempt`（`reason: 'ownership_mismatch'`）。

---

## 11. 跨会话检索 vs R12 边界

| 能力 | 策略 | 实现落点 |
|---|---|---|
| 发起人检索**自己名下已核准简报**（按关键词 `q` / `probe_id` / 时间窗 `from`~`to`） | **允许（强租户隔离）** | `GET /api/dashboard/search` → `ScopedInitiatorRepo.searchApprovedBriefs()`，仅扫描 `initiator_id = ? AND crisis_halted = 0 AND approval_status = 'approved' AND d.status = 'active'` |
| 跨发起人检索 / 检索未核准草稿 / 检索隐藏节点 / 检索危机或原始对话 | **严格禁止** | SQL 层与数据表硬隔离（原始对话密文在 `session_runtime_states`，未核准简报为 `NULL`） |
| 受访者跨会话纵向记忆（内核 `memory.ts`） | **严格禁止（R12）** | `session.ts` 保持 `memory_store: undefined`、`tenant.is_anonymous = true`、`subject_id = null` |
| 用 A 探针内容影响 B 探针的对话 | **严格禁止** | 每会话仅加载本 `session_id` 的隔离状态 |

---

## 12. 职场委托标注与限制（R7）

- **现状落点**：当 `probes.workplace_delegated === true` 时：
  1. `GET /api/sessions/:sessionId/approval` 返回 `workplace_delegated: true`、`workplace_double_confirm_required: true` 及显著提示 `workplace_notice`（明确告知发起人可能是上级/HR、“自愿”可能受限、受访者可隐藏任意节点或随时撤回）。
  2. `POST /api/sessions/:sessionId/approval` 强制校验 `workplace_double_confirm === true`，否则以 **HTTP `422` (`workplace_double_confirm_required`)** 阻断提交并审计，并将确认记录落入 `approved_brief_deliveries.workplace_double_confirmed`。
- **为何限制到这一层**：在当前后端 API 阶段，强制二次确认 + 显著告知 + 逐节点隐藏 + 随时撤回 + R8/R10 脱敏是技术侧可落地的最高粒度自愿性保护；是否完全禁止某类 HR 评估用途属于产品/法务政策决策，已列于 `§17 open_questions`。

---

## 13. 合规信息落地（R18 — 待法务确认）

- `GET /api/sessions/:sessionId/approval` 实时下发结构化 `compliance_notice`：
  - **留存期限**：原始对话加密短期留存 `history_retention_hours = 24h`（到期后由 `purgeExpiredDialogueHistory()` 清理）；已核准简报交付默认留存 `delivery_retention_days = 30d`（DB 层 `CHECK (purge_after > expires_at)`，到期后由 `purgeExpiredApprovedDeliveries()` 清空 `approved_brief_json` 并置 `status='purged'`，不触碰 `audit_logs`）。
  - **同意流程**：`explicit_per_node_opt_in_with_withdrawal`（默认全不核准，须显式 `explicit_consent=true`，敏感/PII 项须经 `pending_pii_review` 单独确认，职场探针须二次确认，支持有效期内即时撤回）。
  - **地区合规与跨境说明**：明确提示模型推理可能经由境外 API 网关处理文本、原始对话不向发起人回传；`legal_review_status` 固定为 `'pending_legal_review'`，**不声称已通过任何法务或地区隐私法规确认**。

---

## 14. 退出码与错误码约定（非静默失败）

### 启动退出码（沿用 3a/3b）
- `0`：正常退出；`1`：运行时/文件系统错误；`2`：Node 版本不满足 `>=22.13.0 <23.0.0`；`3`：非法配置（含持久化 DB 缺失或 <32 字符 `ICEBERG_HISTORY_ENCRYPTION_SECRET`）；`4`：Migration 失败。

### Step 3c HTTP 状态码与错误码矩阵

| 场景 | HTTP 状态码 | `error` 字段 | 说明 |
|---|---|---|---|
| 受访者令牌缺失/跨会话/探针已吊销 | `404` | `not_found` | 统一防存在性枚举 |
| 发起人访问未核准/撤回/过期/危机/他人探针简报 | `404` | `not_found` | 统一防存在性枚举，带 `no-store` |
| 受访者 `ics_...` 访问发起人看板/检索端点 | `401` | `unauthorized` | 记入 `unauthorized_access_attempt` |
| 参数非法 / 代理或越权字段注入 / 未传 `explicit_consent: true` | `400` | `invalid_request` / `invalid_decision` / `consent_required` | 明确指出字段原因 |
| 危机熔断会话尝试任何核准/预览/撤回端点 | `409` | `crisis_halted` | 返回热线卡片与 `deliverables: null` |
| 并发核准或版本冲突（`state_version` 过期 / 租约占用） | `409` | `approval_conflict` | 绝不产生部分可见态或假成功 |
| 会话或探针已过期 | `410` | `session_expired` | 停止核准/撤回 |
| 职场探针未传二次确认 | `422` | `workplace_double_confirm_required` | 附带 R7 职场显著告知文案 |
| 检测到 PII / 原话重叠且未确认脱敏预览 | `422` | `pii_review_required` | DB 置 `pending_pii_review`，附 `pii_findings` 与 WYSIWYG `preview` |
| 简报终稿未通过 R6 护栏校验 | `422` | `guardrail_rejected` | DB 置 `pending_pii_review`，附 `violations`，绝不写入 `approved_brief_json` |

---

## 15. 实测结果（`npm test` 与独立回归原样输出）

以下为本分支干净构建（`rm -rf packages/agent-core/dist server/dist && npm run test:server && npm run typecheck && npm test && npm run test:evals`）的原样摘要（全仓 **141 / 141 pass**，零真实 LLM 调用）：

```text
> iceberg-probe@0.1.0 test:server
> @iceberg/agent-core@0.1.0 build
> @iceberg/server@0.1.0 test
> @iceberg/server@0.1.0 build
# tests 29
# pass 29
# fail 0
# duration_ms 5831.798439

> iceberg-probe@0.1.0 test
> @iceberg/agent-core@0.1.0 test
> @iceberg/agent-core@0.1.0 build
# tests 97
# pass 97
# fail 0
# duration_ms 10112.958394

> @iceberg/server@0.1.0 test
> @iceberg/server@0.1.0 build
# tests 29
# pass 29
# fail 0
# duration_ms 5238.703455

> iceberg-probe@0.1.0 test:evals
> @iceberg/agent-core@0.1.0 build
> @iceberg/server@0.1.0 build
> iceberg-probe@0.1.0 build:evals
# tests 15
# pass 15
# fail 0
# duration_ms 864.294339
```

其中 Step 3c 新增测试文件：
- `server/test/approval-delivery-board.test.ts`（5 项）：全闭环核准/改写（R16 版本递增与修订记录）/隐藏/撤回/到期清理、有隐藏 vs 无隐藏发起人简报**逐字节等价**、多类 PII 脱敏与 `pending_pii_review` 门禁 + R7 职场二次确认 + 租户隔离跨会话检索、Migration `v4` 三元外键与留存 `CHECK`、WYSIWYG 预览一致性 + R6 护栏清洗 + 吊销探针后仍可撤回核准。
- `server/test/malicious-adversarial-3c.test.ts`（1 项，覆盖 §5.1 全部 9 项攻击向量）：未核准全端点探测、核准后撤回探测、多类 PII 与原话植入扫描、隐藏节点等价、危机全核准端点阻断与看板零危机措辞、跨发起人越权读取统一 404 + 审计、受访者令牌越权访问 3c 发起人端点 401、10 并发核准原子性（1 胜 9 冲突）、全库与全响应金丝雀零泄露。

---

## 16. `kernel_bugs_found`

- **未发现** `@iceberg/agent-core` 的新阻断性 Bug（`packages/agent-core/src/` 与 `evals/` 保持 0 字节改动）。
- 说明一点边界分工（非内核 Bug）：`packages/agent-core/src/guardrails.ts` 的 `redactPII()` 覆盖了身份证/邮箱/电话/机构后缀与常见姓名上下文，未覆盖中国省市区具体地址/楼宇、IM 社交账号（微信/QQ）、工号与原话片段重合校验；本步在不修改内核的前提下于 `server/src/delivery.ts` 叠加了确定性扩展 PII 检测层，并始终与内核 `redactPII()`、`compileDeliverables()`、`approveBriefAfterPIIReview()`、`checkBriefGuardrails()` 串联执行。

---

## 17. `open_questions`（需项目负责人拍板的决策项）

1. **发起人吊销探针后，已核准简报的可见性与受访者撤回权限边界？**
   - *背景*：当前实现禁止在已吊销探针上提交**新**核准，但允许受访者在有效期内对已核准简报继续执行**撤回**（避免发起人通过吊销探针锁死已交付内容）；而发起人侧在未撤回前仍可读已核准简报。
   - *我的倾向*：保持“允许受访者撤回（同意主权优先）”；若产品要求“吊销探针后发起人也一并失去历史简报访问权”，只需在 `getApprovedBriefForProbe()` 与 `searchApprovedBriefs()` 增加 `AND p.status = 'active'`。
2. **职场委托（`workplace_delegated = 1`）是否需要更强的产品/制度限制（例如禁止用于绩效/裁员或限制最大留存期）？**
   - *背景*：目前实现了显著告知 + 强制二次确认（`workplace_double_confirm=true`）+ 逐节点隐藏 + 随时撤回。
   - *我的倾向*：技术层保持当前强守卫，同时由法务与产品在对外协议中明确禁止将其作为人事处分/单方面考核依据（R7/R18）。
3. **是否需要为 PII 检测引入可选的二级 LLM 审校（保留确定性规则作为硬底线）？**
   - *背景*：当前 100% 确定性规则无外部依赖、零降级风险，且对无上下文的生僻人名/小众缩写通过 `known_names`/`known_companies` 与受访者 WYSIWYG 预览兜底。
   - *我的倾向*：维持确定性规则 + WYSIWYG 受访者预览作为默认主路径；若后续接入二级 LLM 审校，必须作为**增量标记**而非替代确定性规则，且不可用时自动退化为 `pending_pii_review`。
4. **撤回后发起人“已读记录”是否需要向受访者展示回执？**
   - *背景*：当前 `audit_logs` 已完整记录每次 `dashboard_brief_read` 与 `approval_withdrawn`，但尚未向受访端暴露“发起人是否已查阅过”。
   - *我的倾向*：Step 3c 暂不向受访端暴露发起人查阅时间（最小信息暴露，避免增加职场心理压力），留待 Step 4 前端产品评审统一决定。
