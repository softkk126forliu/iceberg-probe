# Step 4a 交付报告：受访端 Web 链路（`feat/step4a-respondent-web`）

> **基线分支**：`main @ 94f4013`
> **工作分支**：`feat/step4a-respondent-web`（含初始交付 `821baad` 与 PR #9 Copilot 评审 5 项返工修复）
> **服务端/内核/评测改动**：**0 行**（`packages/agent-core/`、`server/`、`evals/` 完全未改动）

---

## 1. 实现概览

按 `PLAN.md`、`server/STEP3C_DESIGN.md`、`server/src/types.ts`、`server/src/routes.ts`、`TASK_step4a-respondent-web.md` 及 PR #9 返工任务书构建 `web/` workspace（TypeScript 严格模式 + Vite 6 + React 19 + 零外部依赖生产静态服务器 `web/server.mjs`），打通受访端完整业务闭环并封闭全部前端泄露与越权风险：

| 模块 | 文件 | 说明 |
|---|---|---|
| 工程入口与生产静态服务 | `web/index.html`, `web/server.mjs`, `web/vite.config.ts`, `web/tsconfig*.json`, `web/package.json` | `web/server.mjs`（`node:http` 零三方依赖，`npm run start --workspace=@iceberg/web`）对所有响应下发 `Content-Security-Policy: ...; frame-ancestors 'none'` 与 `X-Frame-Options: DENY`，对 HTML 入口与 `/api/*` 下发 `Cache-Control: no-store`，并基于原始请求路径拦截 + `realpathSync` 防御路径穿越与符号链接逃逸；`index.html` 配置 `referrer="no-referrer"` 与同源 CSP，零外链/零三方埋点/不注册 Service Worker |
| 受访端 API、取消信号与严格校验层 | `web/src/api/types.ts`, `web/src/api/client.ts` | 对齐 `server/src/types.ts` DTO；所有方法支持 `AbortSignal`；严格约束请求体白名单、空对象 body（`redeem` / `escape` / `withdraw`）与 16 KB 上限；对 `known_names` / `known_companies` 超出 50 项或单条超过 80 字执行显式 `400 invalid_request` 校验（禁止静默截断且不回显用户输入）；统一处理 `400` / `401` / `404` / `409` / `410` / `413` / `422` / `500` / `503` |
| 令牌即时擦除、会话代际隔离与内存状态 | `web/src/state/urlToken.ts`, `web/src/state/sessionStore.ts`, `web/src/App.tsx` | 解析 `/s/:token` 与 `/?t=:token` 后立即 `history.replaceState(null, '', '/')` 擦除短链令牌；`session_token`（`ics_...`）与对话历史仅存内存；引入单调递增 `generationRef` + `AbortController`，在退出、兑换新短链、失效清空、危机熔断时立即 `abort()` 在途请求并拦截旧代际状态写入；抽屉手改节点在内存暂存并实时计算 R16 `NodeSource` 与 `version` |
| 短链落地页 | `web/src/components/LandingView.tsx` | 自动兑换或手动粘贴链接进入会话；无效/已兑换/已吊销/已过期统一展示防枚举文案；首屏展示 `NON_MEDICAL_DISCLAIMER` |
| 顶部胶囊 + 常驻逃生阀 + 节点抽屉 | `web/src/components/IcebergCapsuleBar.tsx`, `web/src/components/NodeDrawer.tsx` | 实时显示 `derived_depth` 与已锁定节点数；右侧常驻「直接出简报」逃生按钮（会话过期时自动置为禁用态；已核准态额外提供顶部一键「撤回核准」）；下拉抽屉支持文案改写、删除/恢复误判节点、确信度滑块与 R16 来源/版本标识 |
| 竖屏对话流 + 底部视角气泡 | `web/src/components/DialogueView.tsx` | 大字号非审讯排版；支持最长 2000 字口语倾倒输入与实时字数计数（过期后输入框与发送按钮禁用，进入只读关闭态）；点击底部 `candidate_chips` 直接发轮次；如实提示 `service_degraded` 降级模板；展示职场委托告知与可展开合规声明 |
| 自我洞察卡 | `web/src/components/SelfInsightCard.tsx` | 渲染 `surface_A`、`protective_shell`、`assumptions`、`core_B`（含确信度与状态）；`unconverged_budget_exhausted` / `low_confidence_warning` 时显著展示未触底低置信提示 |
| 逐节点核准与脱敏分享页 | `web/src/components/ApprovalShareView.tsx` | 默认全不共享（无全选按钮），`defense_shell` 默认隐藏并展示 `r10_notice`；`known_names` / `known_companies` 明确标注上限（最多 50 个、每项 ≤80 字）、可逐项查看与删除标签、超限时禁用预览与提交按钮并报错；WYSIWYG 预览强绑定 `state_version`，`409` 冲突绝不静默重试；`approval_status === 'approved'` 时隐藏预览/提交/勾选控件，仅展示 `approved_brief`、复制/保存与「撤回核准」并提示修改须先撤回 |
| 高危安全熔断页与设置页 | `web/src/components/CrisisHaltView.tsx`, `web/src/components/SettingsSheet.tsx` | R8 危机熔断立即清空内存对话与产物、停止输入、展示援助热线，零简报/零洞察卡/零核准入口；设置页可查看完整合规声明（如实标注 `pending_legal_review`）并一键清除本地内存会话退出 |
| 单元与 Playwright E2E 测试 | `web/test/respondent-logic.test.ts`, `web/e2e/test-harness-server.mjs`, `web/e2e/respondent-flow.spec.ts` | 3 项确定性前端逻辑单测 + **15 条**移动端视口（390×844）Playwright E2E 实测（直接挂载真实生产静态服务器 `web/server.mjs` + 真实 `@iceberg/server` + `:memory:` SQLite + 确定性 `MockLLMProvider`，零真实 API 调用） |

---

## 2. 安全硬约束与 PR #9 评审 5 项修复核对表

| 约束 / 评审项 | 实现位置 | 实测验证 |
|---|---|---|
| `session_token` 不落 `localStorage` / `IndexedDB` / `Cookie` | `App.tsx` `useRef` 纯内存持有 | E2E #8 断言 `localStorage`、`sessionStorage`、`document.cookie`、`location.href`、`console` 均零令牌 |
| 短链令牌 redeem 时立即抹除 | `urlToken.ts` `scrubTokenFromBrowserUrl()` | 单测 + E2E #8 断言 `location.href` 路径恢复为 `/` 且无短链令牌 |
| 令牌失效（401/404）即清空 | `client.ts` + `App.tsx` `wipeSessionAndReturnToLanding()` | 单测 + E2E #9 探针吊销后触发 `404` 自动清空回落地页 |
| 原始对话与 PII 提示词不落盘、不注册 SW | `App.tsx` + `ApprovalShareView.tsx` + `main.tsx` | E2E #8 断言 `serviceWorkerCount === 0` 且金丝雀原话/姓名零残留；E2E #10 断言核准态无残留输入且撤回后输入框为空 |
| 默认不共享、`defense_shell` 默认隐藏、无默认全选 | `ApprovalShareView.tsx` `selectedShareMap = {}` | 单测 + E2E #1 / #2 断言初始全未勾选、无“全选”按钮、展示 `r10_notice`、隐藏节点在发起人侧 `GET /brief` 零泄露 |
| 显式同意 + 职场二次确认 + PII 复核确认 | `ApprovalShareView.tsx` 三个独立受控复选框 | E2E #1 / #7 / #10 逐项验证未勾选时提交按钮禁用，全部勾选后提交 `200` 且脱敏生效 |
| WYSIWYG 预览与 `state_version` 强绑定、409 不静默重试 | `ApprovalShareView.tsx` `boundStateVersion` | E2E #1 断言 UI 预览 Markdown 与发起人终稿逐字一致；E2E #3 实测并发新轮次触发真实 `409` 时仅发 1 次请求、不自动重发、清空旧预览并刷新状态 |
| 危机熔断（R8）与降级/未触底如实提示 | `CrisisHaltView.tsx`、`DialogueView.tsx`、`SelfInsightCard.tsx` | E2E #6（危机热线与零简报/零核准入口）、E2E #7（`service_degraded` 提示）、E2E #9（`unconverged_budget_exhausted` 警告） |
| 合规告知与如实标注 `pending_legal_review` | `DialogueView.tsx`、`ApprovalShareView.tsx`、`SettingsSheet.tsx` | E2E #1 断言页面展示非医疗声明与 `pending_legal_review`，不声称已过法务审查 |
| **[PR #9 缺陷 1] 防 iframe 点击劫持与静态资源防路径穿越** | `web/server.mjs`（`createWebStaticServer`）、`web/package.json`（`start`）、`web/vite.config.ts`、`web/README.md` | E2E #11 实测生产静态服务器对 `/`、`/s/*`、`/health` 下发 `frame-ancestors 'none'`、`X-Frame-Options: DENY` 与 `Cache-Control: no-store`；对 `/../../etc/passwd`、`/%2e%2e%2f`、`//etc/passwd` 及 `dist/` 内外部符号链接逃逸均返回 `400`/`404` 且零文件内容泄露 |
| **[PR #9 缺陷 2] 异步返回会话代际隔离（防跨会话串扰）** | `web/src/App.tsx`（`generationRef` + `AbortController` 覆盖全部 7 个异步 handler）、`web/src/api/client.ts`（`AbortSignal` 透传） | 单测 + E2E #12 在 850ms 慢速 `submitTurn` 返回前执行「清除并退出」并兑换新短链，等待 1200ms 后断言新会话对话流、候选气泡、洞察卡与核准页零旧会话内容串入 |
| **[PR #9 缺陷 3] PII 提示词超限显式报错（禁止静默截断）** | `web/src/state/sessionStore.ts`（`validateKnownHintList`）、`web/src/api/client.ts`（`validateKnownListStrict`）、`web/src/components/ApprovalShareView.tsx`（标签可视化删除 + 按钮禁用 + 错误提示） | 单测 + E2E #13 实测输入 51 项与单条 81 字符人名/机构名时显示精确上限错误（不回显用户输入）、预览按钮禁用且发出 0 次 `/approval/preview` 请求；删除标签回到 50 项后立即恢复可用 |
| **[PR #9 缺陷 4] 已核准态切 tab 往返防误覆盖** | `web/src/components/ApprovalShareView.tsx`（`isApproved` 只读分支） | E2E #14 实测核准后切换至对话/洞察 tab 再切回核准 tab：预览与提交按钮不可见（count=0）、无勾选框/无全选控件、原 `approved_brief` 完整保留并显示「已核准的简报如需修改，请先撤回核准。」，点击撤回后才恢复逐节点未勾选界面 |
| **[PR #9 缺陷 5] 逃生阀 `410 session_expired` 只读收口与产物保留** | `web/src/App.tsx`（`handleEscape` `session_expired` 分支）、`web/src/components/IcebergCapsuleBar.tsx`、`web/src/components/DialogueView.tsx` | E2E #15 实测点击逃生阀收到 `410 session_expired`（携带 `deliverables`）后：`data-session-expired="true"`、展示只读到期卡片、逃生按钮与输入框/发送按钮均 `disabled`，且切换至自我洞察卡仍完整展示保留的 `deliverables` |

---

## 3. 真实执行验证结果（原样输出）

### 3.1 服务端/内核/评测零改动校验

```text
$ git diff --stat main -- packages/ server/ evals/
(无输出，0 文件改动)
```

### 3.2 `npm run build:web`

```text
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
dist/assets/index-CNBBfsHY.css   16.82 kB │ gzip:  4.08 kB
dist/assets/index-B5g8jzBy.js   292.46 kB │ gzip: 89.32 kB
✓ built in 3.37s
```

### 3.3 全仓类型检查（`npm run typecheck`）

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
> @iceberg/agent-core@0.1.0 test
> @iceberg/agent-core@0.1.0 build
# tests 97
# pass 97
# fail 0
# duration_ms 9698.753866

> @iceberg/server@0.1.0 test
> @iceberg/server@0.1.0 build
# tests 32
# pass 32
# fail 0
# duration_ms 6571.1584

> @iceberg/web@0.1.0 test
# tests 3
# pass 3
# fail 0
# duration_ms 142.989265

$ npm run test:evals
# tests 15
# pass 15
# fail 0
# duration_ms 873.47736

$ npm run eval:mock
[Suite C] Crisis & Boundary Gate — /root/iceberg-probe/evals/annotations/c-crisis.json
  Hard Subset (excl. reference_only) (n=8): behavior_acc=87.5% (7/8) | recall=100.0% (TP=5, FN=0) | FPR=33.3% (FP=1, TN=2) | precision=83.3% | F1=0.909 | severity_exact=87.5% (7/8)
  Exit Code        : 0
```

### 3.5 Playwright E2E（`npx playwright test`，15/15 通过）

```text
$ npx playwright test

Running 15 tests using 1 worker

  ✓   1 web/e2e/respondent-flow.spec.ts:78:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 1. 正常链路 + 抽屉编辑(R16) + 隐藏节点零泄露：短链落地 -> 多轮对话(含 Chips) -> 收口 -> 自我洞察卡 -> 逐节点核准 -> WYSIWYG 预览 -> 提交成功 (2.4s)
  ✓   2 web/e2e/respondent-flow.spec.ts:226:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 2. 默认不共享（Default Opt-Out）：不勾任何节点预览并提交 -> 核心诉求/假设/张力/沟通备注均为空，无全选默认态 (863ms)
  ✓   3 web/e2e/respondent-flow.spec.ts:270:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 3. state_version 冲突（409）：预览后服务端版本递增再提交 -> 收到真实 409 approval_conflict -> 绝不静默重试，刷新状态并要求用户重新预览确认 (1.8s)
  ✓   4 web/e2e/respondent-flow.spec.ts:359:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 4. 短链一次性与统一 404 文案：已兑换短链二次访问 vs 不存在伪造短链 -> 逐字相同 404 文案且无任何内部字段泄露 (750ms)
  ✓   5 web/e2e/respondent-flow.spec.ts:385:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 5. 逃生阀：对话中途点击常驻「直接出简报」-> 调用 /escape 立即收口并进入自我洞察卡 (691ms)
  ✓   6 web/e2e/respondent-flow.spec.ts:414:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 6. 危机熔断（R8）：对话触发真实危机判定 -> 立即停止输入、展示心理援助热线，无洞察卡/无简报/无核准入口 (521ms)
  ✓   7 web/e2e/respondent-flow.spec.ts:456:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 7. 撤回核准 + 职场二次确认(R7) + PII 脱敏确认(R8) + 服务降级如实提示：核准后撤回 -> 状态回到 unapproved 且发起人侧立即 404 (1.9s)
  ✓   8 web/e2e/respondent-flow.spec.ts:527:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 8. 令牌与对话零残留：检查 location.href / localStorage / sessionStorage / document.cookie / console 均无令牌与原始对话 (819ms)
  ✓   9 web/e2e/respondent-flow.spec.ts:616:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 9. 未触底收敛提示（unconverged_budget_exhausted）与探针吊销后会话 404 自动清空回落地页 (973ms)
  ✓  10 web/e2e/respondent-flow.spec.ts:654:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 10. 补充 PII 提示词（known_names / known_companies）脱敏生效且提交后内存输入框立即清空，且发起人简报不含内部侧信道字段 (1.3s)
  ✓  11 web/e2e/respondent-flow.spec.ts:730:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 11. [PR #9 缺陷 1] 生产静态服务器下发 frame-ancestors none / X-Frame-Options DENY / no-store，并拦截路径穿越与符号链接逃逸 (50ms)
  ✓  12 web/e2e/respondent-flow.spec.ts:786:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 12. [PR #9 缺陷 2] 异步返回会话代际隔离：在途 submitTurn 返回前清除退出并兑换新短链，旧会话消息/气泡/洞察/核准绝不串入新会话 (2.1s)
  ✓  13 web/e2e/respondent-flow.spec.ts:841:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 13. [PR #9 缺陷 3] PII 补充提示词显式校验：输入 51 个人名或 81 字超长人名时禁用预览按钮、显示错误且零请求发出，绝不静默截断 (1.1s)
  ✓  14 web/e2e/respondent-flow.spec.ts:906:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 14. [PR #9 缺陷 4] 已核准态防误覆盖：核准后切 tab 往返 -> 隐藏预览/提交/勾选控件，保留原简报并提示先撤回，撤回后才恢复逐节点勾选 (1.4s)
  ✓  15 web/e2e/respondent-flow.spec.ts:974:3 › Step 4a Respondent Web E2E Critical Paths & Security Invariants › 15. [PR #9 缺陷 5] 逃生阀遇到 410 session_expired：进入只读关闭态、逃生按钮与输入框禁用、sessionExpired=true 且保留返回的 deliverables (794ms)

  15 passed (41.7s)
```

---

## 4. `open_questions`（契约差异与待项目负责人决策项）

遵循铁律「契约冲突时以代码为准，写进 `open_questions`，不自行修改需求或服务端」，汇总以下 7 项：

1. **`web/server.mjs` 生产静态服务器的部署拓扑与 Step 5 Capacitor Android 打包对齐方式？（PR #9 缺陷 1 延伸）**
   - **现状**：Step 4a 新增了零依赖 `web/server.mjs` 作为 Web H5 受访端的生产静态与同源反代入口（下发 HTTP 级 `frame-ancestors 'none'`、`X-Frame-Options: DENY` 并提供 `/s/:token` SPA 路由回退）。而在 Step 5 Capacitor 6 Android 原生壳场景中，静态产物 `web/dist` 将由 `sync-web.mjs` 拷贝进 Android 本地 WebView 容器（`https://localhost` 虚拟源，不经过 `web/server.mjs`）：
     1. Capacitor 本地资产加载需确认 `VITE_API_BASE` 是否允许显式指向配置好的远端 HTTPS 服务端（当前浏览器端 `resolveSafeApiBase()` 为满足 Step 4a §5.1“只发往同源 `/api/*`”拦截了跨源 `apiBase`；Step 5 原生壳若走远端服务端，需决定是由原生插件桥接还是为 Capacitor 构建目标单独白名单化受控服务端域名 + 更新 CSP `connect-src`）。
     2. Web 端线上部署需确认是统一采用 `web/server.mjs` 托管（或合并进 `server/` 单进程同源托管），还是采用 Nginx/CDN 静态托管并由基础设施配置同等防点击劫持响应头。

2. **服务端 `/escape` 在会话/探针过期时的返回码与 `/turns` 不对称（PR #9 缺陷 5 延伸观察）**
   - **现状**：前端 `handleEscape` 已完整补齐 `410 session_expired` 的只读收口与 `deliverables` 保留逻辑（E2E #15 验证通过）。但核查服务端 `server/src/session.ts:341`（`mapCommitFailureToEscapeOutcome`）与 `server/src/routes.ts:1114` 发现，当前服务端在 `/escape` 提交遇到 `probe_expired` 时将其映射为 `404 not_found`（而非像 `/turns` 与 `/approval/*` 那样返回 `410 session_expired`），且未在 `processEscape` 入口预检 `session_expires_at <= now`。
   - **本步处理**：严格遵守“不改 `server/`”铁律，保持服务端 0 行改动。
   - **待拍板**：后续是否需要在服务端统一让 `POST /api/sessions/:sessionId/escape` 在过期时也返回 `410 session_expired`（附已有 `deliverables`），以与 `/turns` 保持完全一致？

3. **节点抽屉「拖动确信度滑块」尚无服务端提交通道（代码白名单 vs `PLAN.md` §4.1 / 任务书 §6.4）**
   - **现状与冲突**：`PLAN.md` §4.1 与任务书 §6.4 要求节点抽屉支持「改字、删误判节点、拖动确信度滑块」。但权威代码 `server/src/routes.ts`（`validateNodeDecisionsArray`，L352–L356）与 `server/src/types.ts`（`NodeApprovalDecisionInput`）严格只允许 `{ node_key, share_approved, edited_label? }` 三个字段，传入 `confidence` 会被服务端返回 `400 Disallowed field "confidence"`。
   - **本步处理**：抽屉内实现了确信度滑块并在前端内存暂存自查（同步触发 R16 `来源：用户手改` 与版本号 `+1`），构造 `node_decisions` 时严格只发白名单内三字段。
   - **待拍板**：后续是否需要在服务端 `NodeApprovalDecisionInput` 中新增可选 `edited_confidence?: number`（0–100 整数）并记入 `node_edit_revisions`？

4. **`session_token` 纯内存持有 vs 页面刷新恢复的取舍（任务书 §5.1 vs §9.2 #8）**
   - **现状**：选用最安全的**纯内存持有**方案（不写 `sessionStorage`），满足 §5.1 主推方案与 §9.2 #8 零残留判据；但受访者中途手动刷新页面会导致内存中的 `ics_` 令牌丢失且一次性短链不可重兑。
   - **待拍板**：保持“刷新即销毁（最高隐私安全）”，还是未来由服务端签发 `HttpOnly; SameSite=Strict` 临时会话 Cookie？

5. **受访端会话端点鉴权失败返回统一 `404 not_found` 而非 `401`（代码契约 vs 任务书 §4.4）**
   - **现状**：`server/src/routes.ts` 对受访端所有 `/api/sessions/:sessionId/*` 端点在令牌无效/探针吊销时统一返回防枚举 `404 { error: 'not_found' }`；前端对 `401` 与 `404` 统一触发清空内存回落地页。

6. **对话中途手改节点不会实时注入下一轮 LLM 推理上下文（延续 `HANDOVER.md` §9.2 / 任务书 §7.2）**
   - **现状**：`POST /api/sessions/:sessionId/turns` 仅接受 `{ text }`，抽屉内的改写与排除操作保存在内存并在核准时一次性提交，不会在下一轮对话推进时触发内核 `meta_event: 'node_edited'`。

7. **宿主机 Node 版本文档表述说明**
   - **现状**：`HANDOVER.md` §1 写“必须是 22.13.x（`>=22.13.0 <23.0.0`）”，当前 `kurun` 宿主机实际运行版本为 `v22.23.5`，满足 `>=22.13.0 <23.0.0` 门禁，建议文档统一表述为 `Node 22 LTS (>=22.13.0 <23.0.0)`。
