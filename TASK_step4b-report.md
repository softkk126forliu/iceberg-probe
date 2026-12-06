# Step 4b 交付报告：发起人看板、精简 X-Ray 透视台与观察者自查通道（`feat/step4b-initiator-board`）

> **基线分支**：`main @ 57e75f1`（Step 4a PR #9 合并后）
> **工作分支**：`feat/step4b-initiator-board`
> **服务端/内核/评测改动**：**0 行**（`git diff --stat main -- server/ packages/ evals/` 为空）

---

## 1. 实现概览

在既有 `web/` workspace 内按严格路由隔离与角色状态互斥原则完成 Step 4b 全部范围，并按 §6.2 精确清理了 Step 4a 节点抽屉中的本地确信度滑块：

| 模块 | 文件 | 说明 |
|---|---|---|
| 顶层路由与状态互斥隔离 | `web/src/RootRouter.tsx`, `web/src/main.tsx`, `web/server.mjs` | 按路径互斥挂载单个顶层组件树：`/initiator` 与 `/initiator/*` 挂载发起人工作台，`/observer` 挂载只读观察者自查页，其余路径挂载受访端 `App`；切换路径即卸载旧组件树并中止在途请求，`ics_` 与 `icb_` 永不并存；`web/server.mjs` 对新增路由同样下发 `frame-ancestors 'none'`、`X-Frame-Options: DENY` 与 `Cache-Control: no-store` |
| 独立发起端客户端与契约层 | `web/src/initiator/initiatorTypes.ts`, `web/src/initiator/initiatorClient.ts` | 与受访端 `RespondentApiClient` 完全独立的 `InitiatorApiClient` 类；客户端层硬拦截误传 `ics_` 令牌；全方法支持 `AbortSignal`；严格对齐请求体白名单、空对象 body 与 16 KB 上限；统一处理 `400`（不重试）/ `401`（清空凭证回认证页）/ `404`（防枚举统一文案）/ `409`（刷新列表）/ `413` / `500`（绝不回显原文） |
| 本地零网络二维码生成器 | `web/src/initiator/qrCodeSvg.ts`, `web/src/initiator/OneTimeLinkModal.tsx` | 纯 TypeScript 零第三方依赖实现 ISO/IEC 18004 标准二维码编码（Byte 模式、GF(256) Reed-Solomon 纠错、掩模惩罚评分、Versions 1–10），输出内联 `<svg>`；零外部二维码 API 请求，短链明文仅在签发弹窗出现一次，关闭或刷新后立即销毁 |
| 发起人工作台（看板 / 创建 / 短链 / 检索 / 用量 / 凭证） | `web/src/initiator/InitiatorPortal.tsx`, `web/src/initiator/BriefReaderSection.tsx`, `web/src/initiator/initiator.css` | 覆盖 `icb_` 认证入口（`type="password"`，仅运行态 `useRef` 持有）、新建探针（即时约束校验 + 职场委托二次确认说明）、探针看板四态与职场显著标注、短链续签与吊销、零缓存简报阅读页（受访者撤回后刷新即刻 `404` 清空旧内容）、跨探针检索（仅自有探针 `<select>` 筛选、原样 `next_cursor` 分页、`limit=51` 提示与 `400` 不重试、纯列表零聚合）、用量明细与凭证轮换/吊销 |
| 精简诚实版 X-Ray 透视台 | `web/src/initiator/XRayLitePanel.tsx` | 分区展示 `[Sensor]`、`[Router]`、`[Guardrail & Critic]`、`[Cost]`；真实读取 `GET /api/usage` 与已核准简报公开收敛信号，明确展示「护栏拦截记录不留存（隐私保护）」，对服务端未开放维度如实标注「不可用」，零伪造数据 |
| 极简观察者自查入口 | `web/src/initiator/ObserverSelfCheck.tsx` | `/observer` 独立只读页面，显著标注「观察者自查（非产品功能）」，仅复用既有 `GET /api/dashboard/probes` 与 `GET /api/probes/:id/brief` 逐条只读核验，零写操作、零敏感哈希、零统计聚合 |
| Step 4a 滑块精确清理（§6.2） | `web/src/components/NodeDrawer.tsx`, `web/src/App.tsx`, `web/src/state/sessionStore.ts`, `web/src/styles.css`, `web/test/respondent-logic.test.ts` | 严格仅在 §6.2.1 指定文件内移除 `stagedConfidence` / `onChangeConfidence` / `has_local_confidence_edit` / `drawer-slider-*` / `drawer-confidence-*`，保留服务端真实 `confidence` 与 `low_confidence_warning` 展示 |
| 单测与 Playwright E2E | `web/test/initiator-logic.test.ts`, `web/e2e/initiator-board.spec.ts` | 新增 2 条发起端单测（本地二维码矩阵与 `InitiatorApiClient` 安全边界）及 13 条 Playwright E2E（覆盖 §6.2.3 滑块移除验证 + §10.2 全部 14 项正负向关键路径） |

---

## 2. §6.2 滑块清理核验与单测数量变化说明

### 2.1 受访端文件改动范围核验
除 `main.tsx`（挂载顶层路由分发器）与 §6.2.1–§6.2.2 明确列出的 5 个文件（`NodeDrawer.tsx`、`App.tsx`、`sessionStore.ts`、`styles.css`、`respondent-logic.test.ts`）外，**未触碰任何其他 Step 4a 受访端组件或 `web/e2e/respondent-flow.spec.ts`（0 行改动，原 15 条 E2E 全部原样通过）**。

### 2.2 滑块残留 `grep` 自查输出（§6.2.3 #1）
```text
$ grep -rnE --exclude-dir={dist,.test-dist,node_modules} "(stagedConfidence|onChangeConfidence|has_local_confidence_edit|drawer-slider|drawer-confidence)" web/src/ web/test/
(无输出，0 匹配)
```
（注：`web/e2e/initiator-board.spec.ts` 中的匹配仅为 §6.2.3 #3 要求的负向断言 `toHaveCount(0)`。）

### 2.3 `web` 单测数量变化说明（§6.2.2）
- 原 Step 4a `web/test/respondent-logic.test.ts` 共 **3 条**单测：按 §6.2.2 将第 2 条用例中的 `stagedConfidence: 90` 移除并改为断言 `effective[0]!.confidence === 80`（服务端原值），**3 条原有单测全部保留且通过（3/3）**。
- Step 4b 新增 `web/test/initiator-logic.test.ts` **2 条**单测（覆盖离线二维码 ISO/IEC 18004 矩阵编码与 `InitiatorApiClient` 跨角色令牌拦截/401/统一 404/500 脱敏/参数范围校验）。
- 因此 `@iceberg/web` 单测总数由 **3 条增加为 5 条（5/5 pass，fail 0）**。

---

## 3. 安全硬约束与负向边界核查（§5 / §7 / §10.3）

### 3.1 安全与隔离核对表
| 约束项 | 实现落点 | 实测用例 |
|---|---|---|
| 发起端 `/initiator/*` 与受访端路由/状态严格隔离，`ics_` 与 `icb_` 不混用 | `RootRouter.tsx` 互斥挂载 + `InitiatorApiClient` 拦截 `ics_` | 单测 + E2E `4b-1` |
| `icb_` 凭证仅存运行态内存，401 即清空 | `InitiatorPortal.tsx` `apiKeyRef` | E2E `4b-1`、`4b-7` |
| 短链明文一次性展示、本地 SVG 二维码零外链 | `OneTimeLinkModal.tsx` + `qrCodeSvg.ts` | 单测 + E2E `4b-2`（拦截全量请求断言外部域名请求数 = 0） |
| 检索 `probe_id` 仅限自有列表下拉筛选，防枚举统一 404 | `InitiatorPortal.tsx` `<select>` + `InitiatorApiClient` | E2E `4b-5`、`4b-6` |
| 职场委托在列表、详情、简报页均显著标注且不做自愿性背书 | `InitiatorPortal.tsx` + `BriefReaderSection.tsx` | E2E `4b-2`、`4b-3`、`4b-4` |
| 简报零缓存，受访者撤回后立即不可见且旧文本零残留 | `BriefReaderSection.tsx` + `openBriefReader()` | E2E `4b-4` |
| 新增路由受 `web/server.mjs` 点击劫持防护头保护 | `web/server.mjs` `isSpaEntryRoute` | E2E `4b-9` |
| X-Ray 精简版如实标注护栏拦截不留存与不可用维度，零假数据 | `XRayLitePanel.tsx` | E2E `4b-8` |
| 观察者通道只读、仅用既有端点、标注「非产品功能」 | `ObserverSelfCheck.tsx` | E2E `4b-10` |

### 3.2 负向边界 `grep` 自查输出（§7.1–§7.4 / §10.3）
```text
$ grep -rni --exclude-dir={dist,.test-dist,node_modules} "arena" web/src/ web/server.mjs
(无输出，0 匹配)

$ grep -rniE "(login|memory|archive|subscription|signup|oauth)" web/src/initiator/ web/src/RootRouter.tsx
(无输出，0 匹配)

$ grep -rniE "(wordcloud|frequency|analytics|stats)" web/src/initiator/ web/src/RootRouter.tsx
(无输出，0 匹配)
```

---

## 4. 真实执行验证结果（原样输出）

### 4.1 服务端 / 内核 / 评测零改动校验
```text
$ git diff --stat main -- server/ packages/ evals/
(无输出，0 文件改动)
```

### 4.2 `npm ci` 与 `npm run build:web`
```text
$ npm ci && npm run build:web
added 78 packages, and audited 82 packages in 4s
found 0 vulnerabilities

> iceberg-probe@0.1.0 build:web
> npm run build --workspace=@iceberg/web

> @iceberg/web@0.1.0 build
> tsc -p tsconfig.json --noEmit && vite build

vite v6.4.6 building for production...
transforming...
✓ 51 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.75 kB │ gzip:   0.46 kB
dist/assets/index-DLkiDVk4.css   21.84 kB │ gzip:   4.80 kB
dist/assets/index-DT7dcWCz.js   360.42 kB │ gzip: 107.43 kB
✓ built in 2.81s
```

### 4.3 全仓严格类型检查（`npm run typecheck`）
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

### 4.4 全量回归基线（`npm test` + `npm run test:evals` + `npm run eval:mock`）
```text
$ npm test
> @iceberg/agent-core@0.1.0 test
> @iceberg/agent-core@0.1.0 build
# tests 97
# pass 97
# fail 0
# duration_ms 8417.426629

> @iceberg/server@0.1.0 test
> @iceberg/server@0.1.0 build
# tests 32
# pass 32
# fail 0
# duration_ms 6025.505877

> @iceberg/web@0.1.0 test
# tests 5
# pass 5
# fail 0
# duration_ms 294.932082

$ npm run test:evals
# tests 15
# pass 15
# fail 0
# duration_ms 977.527902

$ npm run eval:mock
EVAL_MOCK_EXIT=0
  Exit Code        : 0
```

### 4.5 Playwright E2E（`npx playwright test`：28/28 通过 = Step 4a 原 15 条全绿 + Step 4b 新增 13 条全绿）
```text
$ npx playwright test

Running 28 tests using 1 worker

  ✓   1 web/e2e/initiator-board.spec.ts:192:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-0. [§6.2.3 滑块清理验证] 受访端节点抽屉已彻底移除 drawer-slider-* 与 drawer-confidence-*，且改字与删除/恢复仍正常 (1.3s)
  ✓   2 web/e2e/initiator-board.spec.ts:228:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-1. [§10.2 #1 发起人认证] 无效 icb_ 凭证收到真实 401 -> 留在认证入口且零残留；跨角色 ics_ 令牌被拒；有效 icb_ 进入工作台 (628ms)
  ✓   3 web/e2e/initiator-board.spec.ts:266:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-2. [§10.2 #2 & #8 创建探针 + 短链管理 + 本地二维码零外链] 签发明文与 SVG 二维码一次性展示、可复制、关闭/刷新后不可再见明文，支持续签与吊销 (1.6s)
  ✓   4 web/e2e/initiator-board.spec.ts:359:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-3. [§10.2 #3 看板四态与职场委托标注] 待填写 / 梳理中 / 已回传 / 已过期 四态准确渲染且职场委托显著标注 (813ms)
  ✓   5 web/e2e/initiator-board.spec.ts:427:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-4. [§10.2 #4 简报读取与撤回即时性] 阅读已核准简报 -> 受访端撤回 -> 刷新即获 404 且旧简报内容零残留，看板退回梳理中 (755ms)
  ✓   6 web/e2e/initiator-board.spec.ts:485:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-5. [§10.2 #5 跨探针检索与游标分页] 关键词检索 -> has_more + 原样 next_cursor 加载第二页；limit=51 触发 400 且 UI 提示且不重试 (1.3s)
  ✓   7 web/e2e/initiator-board.spec.ts:571:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-6. [§10.2 #6 租户隔离] 访问他人 probe_id vs 不存在 probe_id -> 逐字一致统一 404 文案，不区分不存在与无权 (785ms)
  ✓   8 web/e2e/initiator-board.spec.ts:608:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-7. [§10.2 #7 凭证与简报零落盘] 检查 localStorage / sessionStorage / cookie / location.href / console 均无 icb_ 凭证、简报内容与短链明文 (644ms)
  ✓   9 web/e2e/initiator-board.spec.ts:656:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-8. [§10.2 #9 X-Ray 精简版诚实性] 如实展示护栏拦截不留存与未开放维度不可用说明，零假数据，且 [Cost] 与真实 GET /api/usage 一致 (712ms)
  ✓  10 web/e2e/initiator-board.spec.ts:691:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-9. [§10.2 #10 响应头保护] /initiator、/initiator/briefs/:id 与 /observer 均下发 frame-ancestors none 与 X-Frame-Options DENY (24ms)
  ✓  11 web/e2e/initiator-board.spec.ts:702:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-10. [§10.2 #11 观察者通道] 明确标注「非产品功能」，仅调用既有只读端点、零外部域名请求、零敏感哈希或明文短链泄露 (646ms)
  ✓  12 web/e2e/initiator-board.spec.ts:753:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-11. [§10.2 #12, #13, #14 负向断言] 无 Arena、无账户/记忆/档案/订阅 UI、无词频/分布图/导出/聚合统计（检索页仅列表） (682ms)
  ✓  13 web/e2e/initiator-board.spec.ts:787:3 › Step 4b Initiator Workbench, X-Ray Lite, Observer & §6.2 Cleanup E2E › 4b-12. [§8.1 #8 凭证轮换与吊销] 轮换签发新密钥并自动吊销旧密钥 -> 旧密钥 401，新密钥继续工作，且支持吊销指定自有凭证 (1.1s)
  ✓  14–28 web/e2e/respondent-flow.spec.ts (Step 4a 全部 15 条关键路径与安全对抗测试原样通过)

  28 passed (55.9s)
```

---

## 5. `open_questions`（契约冲突记录与待项目负责人决策项）

遵循铁律「契约优先级以服务端代码为准，发现冲突写进 `open_questions`，不改服务端」，记录以下 3 项：

1. **短链吊销端点路径冲突：任务书导航表 `/api/short-links/:id/revoke` vs 权威代码 `/api/probes/:probeId/short-links/:linkId/revoke`**
   - **冲突详情**：`HANDOVER.md` §6（L216）与 `TASK_step4b-initiator-board.md` §4（L119）导航表写成 `POST /api/short-links/:id/revoke`；但权威服务端路由 `server/src/routes.ts`（L728–L730）实际注册路径为 `POST /api/probes/:probeId/short-links/:linkId/revoke`（若请求前者会落入末尾统一 `404`）。
   - **本步处理**：严格以 `server/src/routes.ts` 代码契约为准，在 `InitiatorApiClient.revokeShortLink()` 中调用 `/api/probes/:probeId/short-links/:linkId/revoke`，已在 E2E `4b-2` 实测吊销成功。建议后续同步更新 `HANDOVER.md` §6 的导航速查文字。

2. **精简版 X-Ray 中部分已落库字段尚无 HTTP 暴露端点（任务书 §6.1 边界报告）**
   - **现状详情**：服务端 SQLite 表 `llm_usage_logs` 与 `session_runtime_states` 内部存有 `model_fast`、`model_deep`、`latency_ms`、`degraded_to_template` 及 `last_diagnosis_json`，但 `server/src/routes.ts` 当前面向发起端开放的端点仅有 `GET /api/usage`（返回脱敏聚合计数 `total_turns_recorded`、`total_llm_calls`、`prompt_tokens`、`completion_tokens`、`total_tokens`、`estimated_cost_usd`）与 `GET /api/probes/:id/brief`（返回已核准简报的 `convergence_status` 与 `low_confidence_warning`），未通过任何受访端或发起端 HTTP 路由返回单轮 `last_diagnosis_json`、路由命中规则/`R:Q` 比值或单轮模型名/耗时/降级标记。
   - **本步处理**：严格遵守「服务端 0 diff」与 §6.1 指引，不新增服务端端点、不伪造任何数据；`XRayLitePanel.tsx` 真实展示 `GET /api/usage` 全部返回指标及已核准简报公开收敛态，对 `[Guardrail & Critic]` 明确标注「护栏拦截记录不留存（隐私保护）」，对服务端未通过 API 暴露的单轮 `[Sensor]`、`[Router]`（含 `R:Q`）及单轮模型名/耗时/降级标记如实标注「不可用」。
   - **待拍板**：当前未向发起端暴露 `last_diagnosis_json` 实际上更有利于保护受访者未核准的防御姿态隐私；若后续希望项目负责人在观察者自查视角看到模型名称或单轮耗时，是否仅对已核准会话开放脱敏后的模型/耗时元数据，还是保持现状永不暴露？

3. **历史有效凭证列表查询接口缺失说明**
   - **现状详情**：`server/src/routes.ts` 提供了 `POST /api/credentials/rotate` 与 `POST /api/credentials/:credentialId/revoke`，未提供 `GET /api/credentials` 查询接口。
   - **本步处理**：工作台「凭证管理」面板在运行态展示当次会话内新签发的凭证元数据（`id`、`key_prefix`、`label`、`status`、`expires_at`）与一键吊销按钮，同时支持手动输入已知自有 `credential_id` 执行吊销。保持现状即可满足密钥轮换与应急吊销需求，无需新增端点。
