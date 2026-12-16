# Step 4b 交付报告：发起人看板、精简 X-Ray 透视台与观察者自查通道（`feat/step4b-initiator-board`）

> **基线分支**：`main @ 57e75f1`（Step 4a PR #9 合并后）
> **工作分支**：`feat/step4b-initiator-board`（含初始交付 `adf4320` 与 PR #10 Copilot 评审全部 6 项返工修复）
> **服务端/内核/评测改动**：**0 行**（`git diff --stat main...HEAD -- server/ packages/ evals/` 为空）

---

## 1. 实现概览

在既有 `web/` workspace 内按严格路由隔离与角色状态互斥原则完成 Step 4b 全部范围、§6.2 受访端滑块清理以及 PR #10 评审全部 6 项缺陷修复：

| 模块 | 文件 | 说明 |
|---|---|---|
| 顶层路由与状态互斥隔离 | `web/src/RootRouter.tsx`, `web/src/main.tsx`, `web/server.mjs` | 按路径互斥挂载单个顶层组件树：`/initiator` 与 `/initiator/*` 挂载发起人工作台，`/observer` 挂载只读观察者自查页，其余路径挂载受访端 `App`；切换路径即卸载旧组件树并中止在途请求，`ics_` 与 `icb_` 永不并存；`web/server.mjs` 对新增路由同样下发 `frame-ancestors 'none'`、`X-Frame-Options: DENY` 与 `Cache-Control: no-store` |
| 独立发起端客户端与契约层 | `web/src/initiator/initiatorTypes.ts`, `web/src/initiator/initiatorClient.ts` | 与受访端 `RespondentApiClient` 完全独立的 `InitiatorApiClient` 类；客户端层硬拦截误传 `ics_` 令牌；全方法支持 `AbortSignal`；严格对齐请求体白名单、空对象 body 与 16 KB 上限；统一处理 `400`（不重试）/ `401`（清空凭证回认证页）/ `404`（防枚举统一文案）/ `409`（刷新列表）/ `413` / `500`（绝不回显原文） |
| 本地零网络二维码生成器 | `web/src/initiator/qrCodeSvg.ts`, `web/src/initiator/OneTimeLinkModal.tsx` | 纯 TypeScript 零第三方依赖实现 ISO/IEC 18004 标准二维码编码（Byte 模式、GF(256) Reed-Solomon 纠错、掩模惩罚评分、Versions 1–10），导出 `QR_QUIET_ZONE_MODULES = 4` 与 `buildModalQrCode()` 强制四周 4 模块合规静区，输出内联 `<svg>`；零外部请求，短链明文仅在签发弹窗出现一次，关闭或刷新后立即销毁 |
| 发起人工作台（看板 / 创建 / 短链 / 检索 / 用量 / 凭证） | `web/src/initiator/InitiatorPortal.tsx`, `web/src/initiator/BriefReaderSection.tsx`, `web/src/initiator/initiator.css` | 覆盖 `icb_` 认证入口（`type="password"`，仅运行态 `useRef` 持有）、新建探针（即时约束校验 + 职场委托二次勾选）、看板四态与职场显著标注、短链续签与吊销、零缓存简报阅读（撤回即刻 `404` 清空旧内容）、跨探针检索（仅自有探针 `<select>` 筛选、原样 `next_cursor` 分页、`limit=51` 提示与 `400` 不重试、纯列表无聚合）、用量明细与凭证轮换/吊销；子视图导航统一轮换代际 + `probeId` 双重归属校验 + `pushState`/`popstate` 同步历史栈 |
| 精简诚实版 X-Ray 透视台 | `web/src/initiator/XRayLitePanel.tsx` | 分区展示 `[Sensor]`、`[Router]`、`[Guardrail & Critic]`、`[Cost]`；真实读取 `GET /api/usage` 与已核准简报公开收敛信号，明确展示「护栏拦截记录不留存（隐私保护）」，对服务端未开放维度如实标注「不可用」，零伪造数据 |
| 极简观察者自查入口 | `web/src/initiator/ObserverSelfCheck.tsx` | `/observer` 独立只读页面，显著标注「观察者自查（非产品功能）」，仅复用既有 `GET /api/dashboard/probes` 与 `GET /api/probes/:id/brief` 逐条只读核验，零写操作、零敏感哈希、零统计聚合 |
| Step 4a 滑块精确清理（§6.2） | `web/src/components/NodeDrawer.tsx`, `web/src/App.tsx`, `web/src/state/sessionStore.ts`, `web/src/styles.css`, `web/test/respondent-logic.test.ts` | 严格仅在 §6.2.1 指定文件内移除 `stagedConfidence` / `onChangeConfidence` / `has_local_confidence_edit` / `drawer-slider-*` / `drawer-confidence-*`，保留服务端真实 `confidence` 与 `low_confidence_warning` 展示 |
| 单测与 Playwright E2E | `web/test/initiator-logic.test.ts`, `web/e2e/initiator-board.spec.ts` | 发起端 3 条单测（全 `web` 6/6 pass）+ **20 条** Step 4b Playwright E2E（连同原 Step 4a 15 条合计 **35/35 passed**） |

---

## 2. 安全硬约束、§6.2 滑块清理与 PR #10 评审 6 项返工核对表

### 2.1 综合核对矩阵

| 约束 / 评审项 | 实现与修复位置 | 实测验证 |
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
| 无 Arena、无账户/记忆/档案/订阅、无词频/统计/导出报表 | 全量组件与路由裁剪 | `grep` 0 匹配 + E2E `4b-11` |
| Step 4a 节点抽屉本地滑块移除（§6.2） | `NodeDrawer.tsx`、`App.tsx`、`sessionStore.ts`、`styles.css`、`respondent-logic.test.ts` | `grep` 源码/单测 0 匹配 + E2E `4b-0` |
| **[PR #10 缺陷 1] 探针详情竞态防串改（高）** | `InitiatorPortal.tsx` `openProbeDetail()`：每次调用强制 `rotateGeneration()` 中止旧请求，并在返回后双重校验 `generationRef.current === gen && selectedDetailIdRef.current === probeId`，`aborted` 静默返回 | **E2E `4b-13`**：延迟探针 A 详情 700ms，在途切往探针 B 详情，等待 900ms 后断言 URL 与内容均为 B，零 A 内容或错误提示 |
| **[PR #10 缺陷 4] 简报阅读竞态防串改（高）** | `InitiatorPortal.tsx` `openBriefReader()`：每次调用强制 `rotateGeneration()` 中止旧请求，返回后双重校验 `generationRef.current === gen && selectedBriefIdRef.current === probeId`，不匹配则静默丢弃且不触发 `loadBoardAndUsage` | **E2E `4b-14`**：延迟探针 A 简报 700ms，在途切往探针 B 简报，等待 900ms 后断言展示 B 的简报正文，零 A 正文覆盖 |
| **[PR #10 缺陷 5] `clearSubViews` 轮换代际中止在途请求（中）** | `InitiatorPortal.tsx` `clearSubViews()` 开头调用 `rotateGeneration()` 立即 `abort()` 旧控制器并失效在途回调；后续 `resetToBoardList` / `switchWorkbenchTab` 中的 `loadBoardAndUsage()` 自动读取新代际 | **E2E `4b-15`**：详情加载中途点击「返回看板列表」，断言旧详情请求被 `abort`、不滞留旧数据且新代际看板列表正常刷新 |
| **[PR #10 缺陷 3] 登出完整清除选中 `probe_id` 及全部跨会话状态（中）** | `InitiatorPortal.tsx` `wipeInitiatorSession()` 补齐清空 `selectedProbeIdForDetail`/`selectedDetailIdRef`、`selectedProbeIdForBrief`/`selectedBriefIdRef` 及全部表单输入状态，并在登出/会话内 401 时将地址栏重置回 `/initiator` | **E2E `4b-16`**：凭证 A 打开探针详情 → 退出 → 凭证 B 重新认证，断言 URL 为 `/initiator`、不自动打开子视图、页面与 DOM 中零旧 `probe_id` 残留 |
| **[PR #10 缺陷 2] URL 单一真源与工作台内浏览器后退/前进（中）** | `InitiatorPortal.tsx` 子视图导航改用 `history.pushState`（已在 `/initiator` 时用 `replaceState` 防堆叠），新增 `popstate` 监听从 `window.location.pathname` 派生当前子视图，`handleAuthenticateSubmit` 同样从当前 URL 派生深链目标 | **E2E `4b-17` & `4b-18`**：打开详情 → `goBack()` 回 `/initiator` 看板 → `goForward()` 重新进入详情且 URL/UI 一致；冷启动直开 `/initiator/briefs/:id` 认证后直达对应简报 |
| **[PR #10 缺陷 6] 二维码静区满足 ISO/IEC 18004 4 模块要求（低）** | `qrCodeSvg.ts` 导出 `QR_QUIET_ZONE_MODULES = 4` 与 `buildModalQrCode()`，`OneTimeLinkModal.tsx` 与单测共用该常量消除裸数字 `3` | **单测 #2 + E2E `4b-19`**：校验 `quietZone === 4`、路径最小坐标 `(4,4)`、SVG `viewBox` 尺寸严格等于 `matrixSize + 8` |

### 2.2 `wipeInitiatorSession` 与全部 `useState` / `useRef` 逐项对照表（缺陷 3 #2 专项复核）

对 `InitiatorPortal.tsx` 中全部运行态引用与 28 项 `useState` 逐一核对，确保跨凭证退出后零状态残留：

| 序号 | 状态 / Ref 名称 | 用途 | `wipeInitiatorSession` 重置动作 |
|---|---|---|---|
| 1 | `apiKeyRef` | 运行态 `icb_` 凭证 | `apiKeyRef.current = null` |
| 2 | `generationRef` / `abortRef` | 异步代际与取消控制器 | `rotateGeneration()`（中止旧请求并递增代际） |
| 3 | `selectedDetailIdRef` / `selectedProbeIdForDetail` | 当前详情探针 ID | `syncSelectedDetailId(null)`（同步置 `null`） |
| 4 | `selectedBriefIdRef` / `selectedProbeIdForBrief` | 当前简报探针 ID | `syncSelectedBriefId(null)`（同步置 `null`） |
| 5 | `isAuthenticated` | 是否通过凭证校验 | `setIsAuthenticated(false)` |
| 6 | `keyInput` | 认证页密钥输入框 | `setKeyInput('')` |
| 7 | `isVerifyingKey` | 认证请求加载态 | `setIsVerifyingKey(false)` |
| 8 | `authError` | 认证错误提示 | `setAuthError(errMsg)` |
| 9 | `activeTab` | 当前工作台一级分区 | `setActiveTab('board')` |
| 10 | `globalNotice` / `globalError` | 顶部操作提示/错误 | `setGlobalNotice(null)` / `setGlobalError(null)` |
| 11 | `boardProbes` / `isLoadingBoard` | 看板列表与加载态 | `setBoardProbes([])` / `setIsLoadingBoard(false)` |
| 12 | `probeDetail` / `isLoadingDetail` / `detailError` | 探针详情数据、加载态、错误 | 全部置 `null` / `false` / `null` |
| 13 | `newLinkHoursInput` / `isMutatingProbeOrLink` | 详情续签小时数与变更态 | `setNewLinkHoursInput('24')` / `false` |
| 14 | `oneTimeLink` | 一次性短链明文弹窗 | `setOneTimeLink(null)` |
| 15 | `briefView` / `isLoadingBrief` / `briefError` | 简报全文、加载态、错误 | 全部置 `null` / `false` / `null` |
| 16 | `topicInput` / `openingPromptInput` / `flowModeInput` | 新建探针文本与模式 | `''` / `''` / `'delegated'` |
| 17 | `workplaceDelegatedInput` / `workplaceAckChecked` | 新建探针职场勾选态 | `false` / `false` |
| 18 | `maxTurnsInput` / `maxTokensInput` / `expiresHoursInput` / `retentionDaysInput` / `isCreatingProbe` | 新建探针配额输入与提交态 | `'8'` / `'24000'` / `'24'` / `'30'` / `false` |
| 19 | `searchQ` / `searchProbeFilter` / `searchFrom` / `searchTo` / `searchLimitRaw` | 检索条件（含上一会话筛选探针 ID） | `''` / `''` / `''` / `''` / `'20'` |
| 20 | `searchResults` / `searchHasMore` / `searchNextCursor` / `hasExecutedSearch` / `isSearching` / `searchError` | 检索结果与游标状态 | `[]` / `false` / `null` / `false` / `false` / `null` |
| 21 | `usageSummary` / `isLoadingUsage` | 用量汇总与加载态 | `null` / `false` |
| 22 | `credLabelInput` / `credDaysInput` / `revokePrevChecked` / `issuedCredentials` / `oneTimeRotatedKey` / `revokeCredIdInput` / `isMutatingCredential` / `credFeedback` / `credError` | 凭证轮换与吊销面板全部状态 | `''` / `'30'` / `false` / `[]` / `null` / `''` / `false` / `null` / `null` |

### 2.3 滑块清理与负向边界 `grep` 自查输出
```text
$ grep -rnE --exclude-dir={dist,.test-dist,node_modules} "(stagedConfidence|onChangeConfidence|has_local_confidence_edit|drawer-slider|drawer-confidence)" web/src/ web/test/
(无输出，0 匹配)

$ grep -rni --exclude-dir={dist,.test-dist,node_modules} "arena" web/src/ web/server.mjs
(无输出，0 匹配)

$ grep -rniE "(login|memory|archive|subscription|signup|oauth|wordcloud|frequency|analytics|stats)" web/src/initiator/ web/src/RootRouter.tsx
(无输出，0 匹配)
```

### 2.4 `web` 单测数量变化说明
- Step 4a 原 3 条单测全部保留（3/3 pass）；Step 4b 新增 3 条发起端与二维码单测（含 PR #10 缺陷 6 新增的 `buildModalQrCode` 4 模块静区单测），合计 **6/6 pass（fail 0）**。

---

## 3. 真实执行验证结果（原样输出）

### 3.1 服务端 / 内核 / 评测零改动校验
```text
$ git diff --stat main...HEAD -- server/ packages/ evals/
(无输出，0 文件改动)
```

### 3.2 `npm run build:web` 与 `npm run typecheck`
```text
$ npm run build:web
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
dist/assets/index-BhPXRIbF.js   362.38 kB │ gzip: 108.02 kB
✓ built in 2.93s

$ npm run typecheck
> @iceberg/agent-core@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit
> @iceberg/server@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit
> @iceberg/web@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit && tsc -p tsconfig.e2e.json --noEmit
```

### 3.3 全量单元测试与评测基线（`npm test` + `npm run test:core` + `npm run test:evals`）
```text
$ npm test
> @iceberg/agent-core@0.1.0 test
# tests 97
# pass 97
# fail 0
# duration_ms 9469.840613

> @iceberg/server@0.1.0 test
# tests 32
# pass 32
# fail 0
# duration_ms 6439.966014

> @iceberg/web@0.1.0 test
# tests 6
# pass 6
# fail 0
# duration_ms 337.224551

$ npm run test:core
# tests 97
# pass 97
# fail 0

$ npm run test:evals
# tests 15
# pass 15
# fail 0
```

### 3.4 Playwright E2E（`npx playwright test`：35/35 通过）
```text
$ npx playwright test

Running 35 tests using 1 worker

  ✓   1 web/e2e/initiator-board.spec.ts:192:3 › 4b-0. [§6.2.3 滑块清理验证] 受访端节点抽屉已彻底移除 drawer-slider-* 与 drawer-confidence-*，且改字与删除/恢复仍正常 (1.4s)
  ✓   2 web/e2e/initiator-board.spec.ts:228:3 › 4b-1. [§10.2 #1 发起人认证] 无效 icb_ 凭证收到真实 401 -> 留在认证入口且零残留；跨角色 ics_ 令牌被拒；有效 icb_ 进入工作台 (639ms)
  ✓   3 web/e2e/initiator-board.spec.ts:266:3 › 4b-2. [§10.2 #2 & #8 创建探针 + 短链管理 + 本地二维码零外链] 签发明文与 SVG 二维码一次性展示、可复制、关闭/刷新后不可再见明文，支持续签与吊销 (1.8s)
  ✓   4 web/e2e/initiator-board.spec.ts:359:3 › 4b-3. [§10.2 #3 看板四态与职场委托标注] 待填写 / 梳理中 / 已回传 / 已过期 四态准确渲染且职场委托显著标注 (925ms)
  ✓   5 web/e2e/initiator-board.spec.ts:427:3 › 4b-4. [§10.2 #4 简报读取与撤回即时性] 阅读已核准简报 -> 受访端撤回 -> 刷新即获 404 且旧简报内容零残留，看板退回梳理中 (1.0s)
  ✓   6 web/e2e/initiator-board.spec.ts:485:3 › 4b-5. [§10.2 #5 跨探针检索与游标分页] 关键词检索 -> has_more + 原样 next_cursor 加载第二页；limit=51 触发 400 且 UI 提示且不重试 (1.4s)
  ✓   7 web/e2e/initiator-board.spec.ts:571:3 › 4b-6. [§10.2 #6 租户隔离] 访问他人 probe_id vs 不存在 probe_id -> 逐字一致统一 404 文案，不区分不存在与无权 (725ms)
  ✓   8 web/e2e/initiator-board.spec.ts:608:3 › 4b-7. [§10.2 #7 凭证与简报零落盘] 检查 localStorage / sessionStorage / cookie / location.href / console 均无 icb_ 凭证、简报内容与短链明文 (595ms)
  ✓   9 web/e2e/initiator-board.spec.ts:656:3 › 4b-8. [§10.2 #9 X-Ray 精简版诚实性] 如实展示护栏拦截不留存与未开放维度不可用说明，零假数据，且 [Cost] 与真实 GET /api/usage 一致 (638ms)
  ✓  10 web/e2e/initiator-board.spec.ts:691:3 › 4b-9. [§10.2 #10 响应头保护] /initiator、/initiator/briefs/:id 与 /observer 均下发 frame-ancestors none 与 X-Frame-Options DENY (24ms)
  ✓  11 web/e2e/initiator-board.spec.ts:702:3 › 4b-10. [§10.2 #11 观察者通道] 明确标注「非产品功能」，仅调用既有只读端点、零外部域名请求、零敏感哈希或明文短链泄露 (539ms)
  ✓  12 web/e2e/initiator-board.spec.ts:753:3 › 4b-11. [§10.2 #12, #13, #14 负向断言] 无 Arena、无账户/记忆/档案/订阅 UI、无词频/分布图/导出/聚合统计（检索页仅列表） (726ms)
  ✓  13 web/e2e/initiator-board.spec.ts:787:3 › 4b-12. [§8.1 #8 凭证轮换与吊销] 轮换签发新密钥并自动吊销旧密钥 -> 旧密钥 401，新密钥继续工作，且支持吊销指定自有凭证 (1.0s)
  ✓  14 web/e2e/initiator-board.spec.ts:835:3 › 4b-13. [PR #10 缺陷 1] 探针详情竞态隔离：打开探针 A 详情在途时切往探针 B 详情 -> 轮换代际并中止旧请求，绝不出现 B 的 URL 配 A 的详情 (1.6s)
  ✓  15 web/e2e/initiator-board.spec.ts:885:3 › 4b-14. [PR #10 缺陷 4] 简报阅读竞态隔离：打开探针 A 简报在途时切往探针 B 简报 -> 绝不出现 B 的 probeId 配 A 的简报正文 (1.6s)
  ✓  16 web/e2e/initiator-board.spec.ts:940:3 › 4b-15. [PR #10 缺陷 5] clearSubViews 轮换代际并中止在途请求：详情加载中途返回或切 tab 时中止旧请求，且新代际看板刷新正常 (1.4s)
  ✓  17 web/e2e/initiator-board.spec.ts:987:3 › 4b-16. [PR #10 缺陷 3] 登出彻底清除选中 probe_id：认证打开详情后退出，换另一份凭证重新认证 -> URL 为 /initiator、不自动打开子视图、DOM 零旧 probe_id 残留 (672ms)
  ✓  18 web/e2e/initiator-board.spec.ts:1030:3 › 4b-17. [PR #10 缺陷 2a] 工作台历史栈与浏览器后退/前进：打开详情 -> goBack() 回看板 /initiator -> goForward() 重新进入详情且 URL 与 UI 一致 (566ms)
  ✓  19 web/e2e/initiator-board.spec.ts:1064:3 › 4b-18. [PR #10 缺陷 2b] 深链直接打开 /initiator/briefs/:id -> 认证后直接进入对应已核准简报视图 (551ms)
  ✓  20 web/e2e/initiator-board.spec.ts:1088:3 › 4b-19. [PR #10 缺陷 6] 签发弹窗二维码静区符合 ISO/IEC 18004（4 模块静区，SVG viewBox = matrixSize + 8） (656ms)
  ✓  21–35 web/e2e/respondent-flow.spec.ts (Step 4a 全部 15 条关键路径与安全对抗测试原样通过)

  35 passed (1.1m)
```

---

## 5. `open_questions`（契约冲突记录与待项目负责人决策项）

遵循铁律「契约优先级以服务端代码为准，发现冲突写进 `open_questions`，不改服务端」，保留原有 3 项并新增第 4 项：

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

4. **发起人工作台子视图改为 `history.pushState` 后与 Step 5 Capacitor Android 打包的对齐建议（PR #10 缺陷 2 延伸）**
   - **背景**：本次修复将 `/initiator`、`/initiator/probes/:id`、`/initiator/briefs/:id` 之间的切换统一改为 `history.pushState` + `popstate` 派生单一真源，使桌面/移动浏览器的后退与前进键能在工作台内部顺畅回退子视图。
   - **Step 5 对齐事项**：
     1. **Android 物理/手势系统返回键桥接**：Capacitor Android WebView 默认在未监听 `@capacitor/app` `backButton` 事件时可能直接退出 Activity，需在 Step 5 桥接 `App.addListener('backButton', ({ canGoBack }) => { if (canGoBack) window.history.back(); else App.exitApp(); })`，即可直接复用本次实现的 `pushState` + `popstate` 栈从简报/详情自然退回看板列表。
     2. **本地资产路由回退与深链（App Links）**：Capacitor 本地 WebView 按文件路径加载静态包时，若通过冷启动深链直接打开 `/initiator/briefs/:id` 或 `/s/:token`，需确保 Capacitor WebView Server 配置 SPA `index.html` 回退（或将深链解析映射到路由入口），与 `web/server.mjs` 的 `isSpaEntryRoute` 行为保持一致。
