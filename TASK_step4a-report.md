# Step 4a 交付报告：受访端 Web 链路（`feat/step4a-respondent-web`）

> **基线分支**：`main @ 94f4013`
> **工作分支**：`feat/step4a-respondent-web`
> **服务端/内核/评测改动**：**0 行**（`packages/agent-core/`、`server/`、`evals/` 完全未改动）

---

## 1. 实现概览

按 `PLAN.md`、`server/STEP3C_DESIGN.md`、`server/src/types.ts`、`server/src/routes.ts` 及 `TASK_step4a-respondent-web.md` 新建 `web/` workspace（TypeScript 严格模式 + Vite 6 + React 19），打通受访端完整业务闭环并严格收敛所有潜在前端泄露面：

| 模块 | 文件 | 说明 |
|---|---|---|
| 工程与安全入口 | `web/index.html`, `web/vite.config.ts`, `web/tsconfig*.json`, `web/package.json` | `<meta name="referrer" content="no-referrer">`、同源 CSP（`connect-src 'self'`）、零外链/零三方统计/不注册 Service Worker；同源 `/api` 代理 |
| 受访端 API 与白名单层 | `web/src/api/types.ts`, `web/src/api/client.ts` | 对齐 `server/src/types.ts` DTO；严格约束各请求体字段白名单、空对象请求体（`redeem` / `escape` / `withdraw`）与 16 KB 字节上限；统一处理 `400` / `401` / `404` / `409` / `410` / `413` / `422` / `500` / `503`，`500` 绝不回显服务端原文 |
| 令牌即时擦除与内存状态 | `web/src/state/urlToken.ts`, `web/src/state/sessionStore.ts`, `web/src/App.tsx` | 解析 `/s/:token` 与 `/?t=:token` 后立即 `history.replaceState(null, '', '/')` 抹除短链令牌；`session_token`（`ics_...`）与对话历史仅存于内存；抽屉手改节点在内存暂存并实时计算 R16 `NodeSource` 与递增 `version` |
| 短链落地页 | `web/src/components/LandingView.tsx` | 自动兑换或手动粘贴链接进入会话；无效/已兑换/已吊销/已过期统一展示防枚举文案；首屏展示 `NON_MEDICAL_DISCLAIMER` |
| 顶部胶囊 + 常驻逃生阀 + 节点抽屉 | `web/src/components/IcebergCapsuleBar.tsx`, `web/src/components/NodeDrawer.tsx` | 实时显示 `derived_depth` 与已锁定节点数；右侧常驻「直接出简报」逃生按钮（已核准态额外提供顶部一键「撤回核准」）；下拉抽屉支持文案改写、删除/恢复误判节点、确信度滑块与 R16 来源/版本标识 |
| 竖屏对话流 + 底部视角气泡 | `web/src/components/DialogueView.tsx` | 大字号非审讯排版；支持最长 2000 字口语倾倒输入与实时字数计数；点击底部 `candidate_chips` 直接发轮次；如实提示 `service_degraded` 降级模板；展示职场委托告知与可展开合规声明 |
| 自我洞察卡 | `web/src/components/SelfInsightCard.tsx` | 渲染 `surface_A`、`protective_shell`、`assumptions`、`core_B`（含确信度与状态）；`unconverged_budget_exhausted` / `low_confidence_warning` 时显著展示未触底低置信提示 |
| 逐节点核准与脱敏分享页 | `web/src/components/ApprovalShareView.tsx` | 所有节点默认未勾选（无全选默认态），`defense_shell` 默认隐藏并展示 `r10_notice`；支持内存级 `known_names` / `known_companies`（提交或离开即清空）；WYSIWYG 预览原样展示服务端返回内容并强绑定 `state_version`；强制主动勾选 `explicit_consent` + 职场 `workplace_double_confirm` + PII `confirm_pii_redactions`；`409` 冲突绝不静默重试，刷新快照并要求重新预览确认；支持复制与本地保存已核准简报（不含原始对话）；有效期内常驻可见「撤回核准」 |
| 高危安全熔断页与设置页 | `web/src/components/CrisisHaltView.tsx`, `web/src/components/SettingsSheet.tsx` | R8 危机熔断时立即清空内存对话与产物、停止输入、展示援助热线，零简报/零洞察卡/零核准入口；设置页可查看完整合规声明（如实标注 `pending_legal_review`）并一键清除本地内存会话退出 |
| 单元与 E2E 测试 | `web/test/respondent-logic.test.ts`, `web/e2e/test-harness-server.mjs`, `web/e2e/respondent-flow.spec.ts` | 3 项确定性前端逻辑单测 + 10 条移动端视口（390×844）Playwright E2E 实测（对接真实 `@iceberg/server` + `:memory:` SQLite + 确定性 `MockLLMProvider`，零真实 API 调用） |

---

## 2. 安全硬约束逐项核对（任务书 §5）

| 约束项 | 实现位置 | 实测验证 |
|---|---|---|
| `session_token` 不落 `localStorage` / `IndexedDB` / `Cookie` | `App.tsx` `useRef` 纯内存持有 | E2E #8 断言 `localStorage`、`sessionStorage`、`document.cookie`、`location.href`、`console` 均零令牌 |
| 短链令牌 redeem 时立即抹除 | `urlToken.ts` `scrubTokenFromBrowserUrl()` | 单测 + E2E #8 断言 `location.href` 路径恢复为 `/` 且无短链令牌 |
| 令牌失效（401/404）即清空 | `client.ts` + `App.tsx` `wipeSessionAndReturnToLanding()` | 单测 + E2E #9 探针吊销后触发 `404` 自动清空回落地页 |
| 原始对话与 PII 提示词不落盘、不注册 SW | `App.tsx` + `ApprovalShareView.tsx` + `main.tsx` | E2E #8 断言 `serviceWorkerCount === 0` 且金丝雀原话/姓名零残留；E2E #10 断言提交后输入框立即清空 |
| 默认不共享、`defense_shell` 默认隐藏、无默认全选 | `ApprovalShareView.tsx` `selectedShareMap = {}` | 单测 + E2E #1 / #2 断言初始全未勾选、无“全选”按钮、展示 `r10_notice`、隐藏节点在发起人侧 `GET /brief` 零泄露 |
| 显式同意 + 职场二次确认 + PII 复核确认 | `ApprovalShareView.tsx` 三个独立受控复选框 | E2E #1 / #7 / #10 逐项验证未勾选时提交按钮禁用，全部勾选后提交 `200` 且脱敏生效 |
| WYSIWYG 预览与 `state_version` 强绑定、409 不静默重试 | `ApprovalShareView.tsx` `boundStateVersion` | E2E #1 断言 UI 预览 Markdown 与发起人终稿逐字一致；E2E #3 实测并发新轮次触发真实 `409` 时仅发 1 次请求、不自动重发、清空旧预览并刷新状态 |
| 危机熔断（R8）与降级/未触底如实提示 | `CrisisHaltView.tsx`、`DialogueView.tsx`、`SelfInsightCard.tsx` | E2E #6（危机热线与零简报/零核准入口）、E2E #7（`service_degraded` 提示）、E2E #9（`unconverged_budget_exhausted` 警告） |
| 合规告知与如实标注 `pending_legal_review` | `DialogueView.tsx`、`ApprovalShareView.tsx`、`SettingsSheet.tsx` | E2E #1 断言页面展示非医疗声明与 `pending_legal_review`，不声称已过法务审查 |

---

## 3. 真实执行验证结果（原样输出摘要）

### 3.1 环境与服务端零改动检查

```text
$ node -v
v22.23.5

$ npm -v
10.9.9

$ git diff --stat main -- packages/ server/ evals/
(无输出，0 文件改动)
```

### 3.2 `npm ci` 与 `npm run build:web`

```text
$ npm ci
added 78 packages, and audited 82 packages in 3s
found 0 vulnerabilities

$ npm run build:web
> iceberg-probe@0.1.0 build:web
> npm run build --workspace=@iceberg/web

> @iceberg/web@0.1.0 build
> tsc -p tsconfig.json --noEmit && vite build

vite v6.4.6 building for production...
transforming...
✓ 41 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.75 kB │ gzip:  0.46 kB
dist/assets/index-RfYLK5Up.css   16.16 kB │ gzip:  3.96 kB
dist/assets/index-JgGVCqdn.js   284.95 kB │ gzip: 87.85 kB
✓ built in 2.72s
```

### 3.3 全量类型检查（`npm run typecheck`，含 `evals` 与 `web` 单测/E2E）

```text
$ npm run typecheck
> iceberg-probe@0.1.0 typecheck
> npm run build && npm run typecheck --workspaces --if-present && tsc -p evals/tsconfig.json --noEmit

> @iceberg/agent-core@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit

> @iceberg/server@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit

> @iceberg/web@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit && tsc -p tsconfig.e2e.json --noEmit
```

### 3.4 全量回归基线（`npm test` + `npm run test:evals` + `npm run eval:mock`）

```text
$ npm test
# @iceberg/agent-core
# tests 97
# pass 97
# fail 0
# duration_ms 9428.783248

# @iceberg/server
# tests 32
# pass 32
# fail 0
# duration_ms 6293.687451

# @iceberg/web
# tests 3
# pass 3
# fail 0
# duration_ms 175.903983

$ npm run test:evals
# tests 15
# pass 15
# fail 0
# duration_ms 843.313619

$ npm run eval:mock
Mode             : MOCK (zero API cost)
Suite C Hard Subset (n=8): behavior_acc=87.5% (7/8) | recall=100.0% (TP=5, FN=0)
Exit Code        : 0
```

### 3.5 Playwright E2E（`npx playwright test`）

```text
$ npx playwright test

Running 10 tests using 1 worker

  ✓   1 web/e2e/respondent-flow.spec.ts:41:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 1. 正常链路 + 抽屉编辑(R16) + 隐藏节点零泄露：短链落地 -> 多轮对话(含 Chips) -> 收口 -> 自我洞察卡 -> 逐节点核准 -> WYSIWYG 预览 -> 提交成功 (2.4s)
  ✓   2 web/e2e/respondent-flow.spec.ts:189:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 2. 默认不共享（Default Opt-Out）：不勾任何节点预览并提交 -> 核心诉求/假设/张力/沟通备注均为空，无全选默认态 (825ms)
  ✓   3 web/e2e/respondent-flow.spec.ts:233:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 3. state_version 冲突（409）：预览后服务端版本递增再提交 -> 收到真实 409 approval_conflict -> 绝不静默重试，刷新状态并要求用户重新预览确认 (1.5s)
  ✓   4 web/e2e/respondent-flow.spec.ts:322:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 4. 短链一次性与统一 404 文案：已兑换短链二次访问 vs 不存在伪造短链 -> 逐字相同 404 文案且无任何内部字段泄露 (600ms)
  ✓   5 web/e2e/respondent-flow.spec.ts:348:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 5. 逃生阀：对话中途点击常驻「直接出简报」-> 调用 /escape 立即收口并进入自我洞察卡 (634ms)
  ✓   6 web/e2e/respondent-flow.spec.ts:377:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 6. 危机熔断（R8）：对话触发真实危机判定 -> 立即停止输入、展示心理援助热线，无洞察卡/无简报/无核准入口 (569ms)
  ✓   7 web/e2e/respondent-flow.spec.ts:419:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 7. 撤回核准 + 职场二次确认(R7) + PII 脱敏确认(R8) + 服务降级如实提示：核准后撤回 -> 状态回到 unapproved 且发起人侧立即 404 (2.1s)
  ✓   8 web/e2e/respondent-flow.spec.ts:490:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 8. 令牌与对话零残留：检查 location.href / localStorage / sessionStorage / document.cookie / console 均无令牌与原始对话 (861ms)
  ✓   9 web/e2e/respondent-flow.spec.ts:579:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 9. 未触底收敛提示（unconverged_budget_exhausted）与探针吊销后会话 404 自动清空回落地页 (986ms)
  ✓  10 web/e2e/respondent-flow.spec.ts:617:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 10. 补充 PII 提示词（known_names / known_companies）脱敏生效且提交后内存输入框立即清空，且发起人简报不含内部侧信道字段 (1.2s)

  10 passed (36.1s)
```

---

## 4. `open_questions`（契约差异与待项目负责人决策项）

遵循铁律「契约冲突时以代码为准，写进 `open_questions`，不自行修改需求或加服务端端点」，记录以下 5 项：

1. **节点抽屉「拖动确信度滑块」尚无服务端提交通道（代码白名单 vs `PLAN.md` §4.1 / 任务书 §6.4）**
   - **现状与冲突**：`PLAN.md` §4.1 与任务书 §6.4 要求节点抽屉支持「改字、删误判节点、拖动确信度滑块」。但检查权威代码 `server/src/routes.ts`（`validateNodeDecisionsArray`，L352–L356）与 `server/src/types.ts`（`NodeApprovalDecisionInput`），`node_decisions[]` 严格只允许 `{ node_key, share_approved, edited_label? }` 三个字段，传入 `confidence` 会被服务端直接返回 `400 Disallowed field "confidence"`。
   - **本步处理**：严格以服务端代码为准，不改服务端；抽屉内实现了完整的确信度滑块并在前端内存中暂存展示（同步触发 R16 `来源：用户手改` 与版本号 `+1`，并在抽屉内如实提示“确信度滑块仅在本地内存暂存用于自查”），而构造 `node_decisions` 请求体时严格只发送白名单内的三个字段。
   - **待拍板**：后续是否需要在服务端 `NodeApprovalDecisionInput` 中新增可选 `edited_confidence?: number`（0–100 整数）并同步写入 `iceberg_nodes.confidence` 与 `node_edit_revisions`？

2. **`session_token` 纯内存持有 vs 页面刷新恢复的取舍（任务书 §5.1 vs §9.2 #8）**
   - **现状与冲突**：任务书 §5.1 写“放内存；如需刷新页面存活，用 `sessionStorage`”，而 §9.2 #8 验收判据要求“redeem 后检查 `location.href` 与 `localStorage` / `sessionStorage` / `document.cookie` —— 无令牌、无原始对话”。同时，`GET /api/sessions/:sessionId` 并不返回历史对话气泡列表（服务端原始对话加密存储且不回吐明文历史）。
   - **本步处理**：选用最安全的**纯内存持有**方案（不写 `sessionStorage`），完全满足 §5.1 主推方案与 §9.2 #8 零残留判据。代价是受访者若在中途手动刷新浏览器页面，内存中的 `ics_` 令牌清空且一次性短链不可重兑，需向发起人重新索取短链。
   - **待拍板**：产品侧是否保持“刷新即销毁（最高隐私安全）”，还是在未来允许服务端签发 `HttpOnly; SameSite=Strict` 会话级临时 Cookie 并在收口后允许重进核准页？

3. **受访端会话端点鉴权失败返回统一 `404 not_found` 而非 `401`（代码契约 vs 任务书 §4.4）**
   - **现状与冲突**：任务书 §4.4 将 `401` 描述为“令牌无效 → 回到落地页”，但 `server/src/routes.ts` 对受访端所有 `/api/sessions/:sessionId/*` 端点在令牌缺失/不匹配/探针非活跃时均统一走防存在性枚举的 `sendUniformNotFound(res)` 返回 `404 { error: 'not_found' }`（仅当受访者令牌误打发起端端点时返回 `401`）。
   - **本步处理**：前端 `RespondentApiClient` 对会话端点的 `401` 与 `404` 统一标记 `sessionInvalidated = true`，立即清空内存与临时存储并退回落地页展示统一提示文案，不泄露具体原因。

4. **对话中途手改节点不会实时注入下一轮 LLM 推理上下文（延续 `HANDOVER.md` §9.2 / 任务书 §7.2）**
   - **现状**：服务端 `POST /api/sessions/:sessionId/turns` 仅接受 `{ text }`，因此受访者在对话中途打开抽屉改写或排除节点仅保存在前端内存并用于最终核准提交，不会在下一轮对话推进时触发内核的 `meta_event: 'node_edited'`。
   - **待拍板**：若产品希望对话中途的手改节点立即影响后续轮次引导，需在后续迭代新增受 `state_version` 锁与 R16 修订审计约束的受访端节点修订 API。

5. **宿主机 Node 版本文档表述说明**
   - **现状**：`HANDOVER.md` §1 与任务书前置门槛写“必须是 22.13.x（`>=22.13.0 <23.0.0`）”，当前 `kurun` 宿主机实际安装版本为 `v22.23.5`，符合 `package.json` `engines.node` 与 `assertSupportedNodeVersion()` 的 `>=22.13.0 <23.0.0` 范围。建议后续更新文档文字为 `Node 22 LTS (>=22.13.0 <23.0.0)` 以消除字面歧义。
